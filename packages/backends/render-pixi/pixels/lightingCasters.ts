import { compileSpatialShaderSource } from "@takten/build" with { type: "macro" };
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  Foliage3D,
  Light3D,
  Model3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
  replaceTerrainSource,
  setFoliageWind3D,
  windField3D,
} from "@takten/graphics3d";
import { surfaceHandle } from "@takten/render";
import {
  addTransform3D,
  refreshTransform3D,
  reparent3D,
  StaticTransform3D,
  Transform3D,
} from "@takten/transform";
import { Effect } from "effect";
import { check } from "./report";
import { makeApp } from "./scene";
import { capture, compareLighting, rgb } from "./spatialLighting";

// The upper pane fades from zero to one across its width. The sill is exactly at the cutoff.
function pane() {
  const positions: number[] = [];
  const colors: number[] = [];
  const normals: number[] = [];
  for (const [bottom, top] of [
    [-1, 1],
    [-1.75, -1.05],
  ] as const) {
    for (const [x, y] of [
      [-1, bottom],
      [1, bottom],
      [1, top],
      [-1, bottom],
      [1, top],
      [-1, top],
    ] as const) {
      positions.push(x, y, 0);
      normals.push(0, 0, 1);
      colors.push(1, 1, 1, top === 1 ? (x + 1) / 2 : 0.5);
    }
  }
  const data = new Float32Array([...positions, ...colors, ...normals]);
  const descriptor = {
    version: 1,
    scenes: ["Main"],
    defaultScene: "Main",
    materials: ["Pane"],
    clips: [],
    nodeNames: ["Screen"],
    bounds: null,
    resources: [{ uri: "0.bin", path: "pane.glb.parts/abcdef/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      scenes: [{ name: "Main", nodes: [0] }],
      nodes: [{ name: "Screen", mesh: 0 }],
      meshes: [
        { primitives: [{ attributes: { POSITION: 0, COLOR_0: 1, NORMAL: 2 }, material: 0 }] },
      ],
      extensionsUsed: ["KHR_materials_unlit"],
      materials: [
        {
          name: "Pane",
          doubleSided: true,
          alphaMode: "MASK",
          alphaCutoff: 0.5,
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] },
        },
      ],
      accessors: [
        {
          componentType: 5126,
          type: "VEC3",
          count: 12,
          bufferView: 0,
          min: [-1, -1.75, 0],
          max: [1, 1, 0],
        },
        {
          componentType: 5126,
          type: "VEC4",
          count: 12,
          bufferView: 0,
          byteOffset: positions.length * 4,
        },
        {
          componentType: 5126,
          type: "VEC3",
          count: 12,
          bufferView: 0,
          byteOffset: (positions.length + colors.length) * 4,
        },
      ],
      bufferViews: [{ buffer: 0, byteLength: data.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
    },
  };
  return {
    fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
    fetchBytes: () => Effect.succeed(new Uint8Array(data.buffer)),
  };
}

async function verticalSpot() {
  const s = await makeApp(129, 65, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const mount = world.spawn();
    const eye = world.spawn();
    const lamp = world.spawn();
    const slab = world.spawn();
    const panel = world.spawn();
    addTransform3D(world, mount);
    addTransform3D(world, eye, { z: 1 });
    addTransform3D(world, lamp, { z: 3 });
    addTransform3D(world, slab, { z: 1.5, scaleX: 0.2, scaleY: 0.2, scaleZ: 0.05 });
    addTransform3D(world, panel, { scaleX: 0.05, scaleY: 0.025 });
    for (const part of [eye, lamp, slab, panel]) reparent3D(world, part, mount, false);
    world.add(eye, Camera3D, { projection: "orthographic", height: 0.02, near: 0.01, far: 10 });
    world.add(eye, Environment3D, { localLights: "clustered", toneMapping: "linear" });
    world.add(lamp, Light3D, {
      kind: "spot",
      intensity: 9,
      color: 0x00ff00,
      range: 4,
      castShadow: true,
      occlusion: "required",
    });
    world.add(slab, Primitive3D, { castShadow: true });
    world.add(slab, Surface3D, { side: "double" });
    world.add(panel, Primitive3D, { kind: "plane", receiveShadow: true });
    // The camera sits between the receiver and a solid blocker behind it.
    const down = { qx: -0.5, qy: 0.5, qz: 0.5, qw: 0.5 };
    const up = { qx: 0.5, qy: 0.5, qz: -0.5, qw: 0.5 };
    const forward = { qx: 0, qy: 0, qz: 0, qw: 1 };
    for (const [axis, pose, angle] of [
      ["wide", down, 0.001],
      ["edge", down, 0.0001],
      ["down", down, 0.00005],
      ["up", up, 0.00005],
      ["forward", forward, 0.00005],
      ["return", down, 0.00005],
    ] as const) {
      addTransform3D(world, mount, pose);
      world.setField(lamp, Light3D, "angle", angle);
      world.setField(slab, Primitive3D, "castShadow", true);
      const label = "lighting-caster-spot-" + axis;
      const blocked = await capture(s, label);
      world.setField(eye, Environment3D, "shadowCache", false);
      compareLighting(label + " agrees with a full redraw", blocked, await capture(s));
      world.setField(eye, Environment3D, "shadowCache", true);
      world.setField(slab, Primitive3D, "castShadow", false);
      const open = await capture(s, label + "-open");
      const shadow = rgb(blocked, 64, 32)[1];
      const direct = rgb(open, 64, 32)[1];
      check(label + " blocks the light axis", direct > 0.05 && shadow < direct * 0.01, {
        shadow,
        direct,
      });
    }
  } finally {
    s.dispose();
  }
}

export async function lightingCasters() {
  await verticalSpot();
  const s = await makeApp(240, 160, {
    graphics3D: "presentation",
    presentationEntities: 16,
    platform: pane(),
  });
  const { assets, render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 10 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 8, far: 30 });
    world.add(eye, Environment3D, {
      exposure: 1,
      toneMapping: "linear",
      localLights: "clustered",
    });
    const receiver = world.spawn();
    addTransform3D(world, receiver, { scaleX: 15, scaleY: 8 });
    world.add(receiver, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(receiver, Surface3D);
    const lamp = world.spawn();
    addTransform3D(world, lamp, { x: -3, z: 4 });
    world.add(lamp, Light3D, {
      kind: "point",
      range: 12,
      intensity: 0,
      angle: 1.3,
      castShadow: true,
      occlusion: "required",
    });
    const box = world.spawn();
    addTransform3D(world, box, { x: -2, y: -1.7, z: 2, scaleZ: 0.06 });
    world.add(box, Primitive3D, { castShadow: true });
    world.addTag(box, StaticTransform3D);
    const parent = world.spawn();
    addTransform3D(world, parent, { scaleY: 1.2 });
    const model = world.spawn();
    const source = assets.asset("model3d", "pane.glb");
    addTransform3D(world, model, { z: 2 });
    world.addTag(model, StaticTransform3D);
    world.add(model, Model3D, { source, castShadow: true });
    world.add(model, VisibilityRange3D);
    reparent3D(world, model, parent, false);
    await Effect.runPromise(assets.whenLoaded([source]));
    await Effect.runPromise(render.prepare("startup"));
    const dark = await capture(s);
    const move = (x: number) => {
      world.setField(parent, Transform3D, "x", x);
      refreshTransform3D(world, parent);
    };
    for (const kind of ["point", "spot"] as const) {
      world.set(lamp, Light3D, { kind, intensity: 50 });
      await Effect.runPromise(render.prepare());
      const first = await capture(s, "lighting-caster-" + kind);
      const held = await capture(s);
      const compiled = [dark, first, held].map((image) => image.diagnostic.stats.programsCompiled);
      const unlit = rgb(dark, 160, 80)[0];
      const draws = held.diagnostic.spatial!.views[0]!.lighting!.shadows[0]?.draws;
      check(
        kind + " retains prepared caster pipelines after a dark startup",
        unlit < 0.005 && compiled.every((n) => n === 0) && draws === 0,
        { unlit, compiled, draws },
      );
      // Project x = -0.5 and +0.5 from z = 2 onto x = 2 and 4 on the back wall.
      const aperture = [rgb(first, 110, 80)[0], rgb(first, 160, 80)[0]];
      const solid = [rgb(first, 130, 80), rgb(first, 130, 112)];
      const shadow = [rgb(first, 200, 80)[0], rgb(first, 200, 140)[0]];
      check(
        kind + " matches glTF vertex alpha and its exact cutoff in color and shadow",
        aperture.every((v) => v > 0.04) &&
          solid.every(([r, g]) => r < 0.005 && g > 0.6) &&
          shadow.every((v) => v < 0.005),
        { aperture, solid, shadow },
      );
      move(0.8);
      const moved = await capture(s, "lighting-caster-" + kind + "-moved");
      world.set(eye, Environment3D, { shadowCache: false });
      compareLighting(kind + " updates the parented mask after a move", moved, await capture(s));
      world.set(eye, Environment3D, { shadowCache: true });
      move(0);
      world.setField(model, VisibilityRange3D, "far", 1);
      const hidden = await capture(s);
      world.setField(model, VisibilityRange3D, "shadowFar", 1);
      const released = await capture(s);
      world.set(model, VisibilityRange3D, { far: 0, shadowFar: 0 });
      const exposed = [moved, hidden, released].map((image) => rgb(image, 200, 80)[0]);
      check(
        kind + " moves, hides and retires the same shadow independently of color",
        exposed[0]! > 0.02 &&
          exposed[1]! < 0.005 &&
          exposed[2]! > 0.02 &&
          rgb(hidden, 130, 80)[0] > 0.04,
        exposed,
      );
      // The untextured model has no UVs. Its top edge bends in opposite
      // directions while the stationary box behind it keeps its depth.
      world.add(model, Foliage3D, { height: 1, sway: 0.7, bend: 0 });
      setFoliageWind3D(s.app, windField3D(0, { x: 5, z: 0 }));
      const swayed = await capture(s, "lighting-caster-" + kind + "-wind");
      const still = await capture(s);
      setFoliageWind3D(s.app, windField3D(0, { x: -5, z: 0 }));
      const reversed = await capture(s, "lighting-caster-" + kind + "-reverse");
      const samples = [swayed, reversed].map((image) => {
        const [r, g] = rgb(image, 122, 61);
        return { silhouette: g - r, direct: rgb(image, 185, 42)[0] };
      });
      const changed = reversed.diagnostic.spatial!.views[0]!.lighting!.shadows[0];
      check(
        kind + " wind moves both the mask and shadow while retaining static depth",
        Math.abs(samples[0]!.silhouette) < 0.01 &&
          samples[0]!.direct > 0.02 &&
          samples[1]!.silhouette > 0.9 &&
          samples[1]!.direct < 0.005 &&
          still.diagnostic.spatial!.views[0]!.lighting!.shadows[0]?.draws === 0 &&
          changed?.static === "reused" &&
          changed.dynamic === "redrawn",
        { samples, changed },
      );
      world.setField(eye, Environment3D, "shadowCache", false);
      compareLighting(kind + " wind clears the previous shadow", reversed, await capture(s));
      world.setField(eye, Environment3D, "shadowCache", true);
      world.remove(model, Foliage3D);
      setFoliageWind3D(s.app, undefined);
      compareLighting(kind + " wind removal restores the original caster", first, await capture(s));
    }

    // A custom slot still uses the pane's gradient and exact-cutoff sill.
    const lit = compileSpatialShaderSource(
      `// @spatial pbr
fn effect(uv: vec2f) -> vec4f { return vec4f(1.0); }`,
      "scratch/pane-lit.shader.wgsl",
    );
    const unlit = compileSpatialShaderSource(
      `// @spatial opaque
fn effect(uv: vec2f) -> vec4f { return vec4f(1.0); }`,
      "scratch/pane-unlit.shader.wgsl",
    );
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.setField(lamp, Light3D, "kind", "point");
    world.add(model, Surface3D, {
      slot: "Pane",
      alphaMode: "mask",
      side: "double",
      color: 0x00ff00,
    });
    for (const program of [lit, unlit]) {
      world.set(model, Surface3D, { shader: surfaceHandle(program), alphaCutoff: 0.5 });
      render.spatial.bindUniforms({ world: "presentation", entity: model }, program).commit();
      const closed = await capture(s, "lighting-caster-pane-" + program.lighting);
      // The next float32 cutoff must reject the same sill in both passes.
      world.setField(model, Surface3D, "alphaCutoff", 0.5 + 2 ** -24);
      const open = await capture(s);
      const [red, green] = rgb(closed, 130, 112);
      const [wallRed, wallGreen] = rgb(open, 130, 112);
      const hole = rgb(closed, 160, 80)[0];
      const solid = rgb(closed, 200, 80)[0];
      const sill = rgb(closed, 200, 140)[0];
      const clear = rgb(open, 200, 140)[0];
      check(
        program.lighting + " matches the displayed sill and point shadow across a one-ulp cutoff",
        green - red > 0.2 &&
          Math.abs(wallGreen - wallRed) < 0.005 &&
          hole > 0.04 &&
          solid < 0.005 &&
          sill < 0.005 &&
          clear > 0.02,
        { red, green, wallRed, wallGreen, hole, solid, sill, clear },
      );
    }
    world.remove(model, Surface3D);
    world.setField(lamp, Light3D, "kind", "spot");

    // An upright heightfield lets us repaint RGB in place without moving the caster.
    world.setField(model, Model3D, "visible", false);
    const shader = compileSpatialShaderSource(
      `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (surfaceTint.r < 0.5) { discard; }
  return vec4<f32>(surfaceTint, 1.0);
}`,
      "scratch/tint.shader.wgsl",
    );
    const tile = { columns: 1, rows: 1, width: 2, depth: 2, heights: [0, 0, 0, 0] };
    replaceTerrainSource(s.app, "panel", { ...tile, colors: Array(4).fill(0xff0000) });
    const panel = world.spawn();
    addTransform3D(world, panel, { z: 2, qx: Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(panel, Terrain3D, { source: "panel", castShadow: true });
    world.add(panel, Surface3D, { shader: surfaceHandle(shader), side: "double", color: 0xff0000 });
    render.spatial.bindUniforms({ world: "presentation", entity: panel }, shader).commit();
    const red = await capture(s);
    const held = await capture(s);
    world.setField(panel, Surface3D, "color", 0);
    const black = await capture(s);
    world.setField(panel, Surface3D, "color", 0xff0000);
    const restored = await capture(s);
    replaceTerrainSource(s.app, "panel", { ...tile, colors: [0, 0, 0, 0] });
    const painted = await capture(s);
    const light = [red, black, restored, painted].map((image) => rgb(image, 180, 80)[0]);
    const draws = held.diagnostic.spatial!.views[0]!.lighting!.shadows[0]?.draws;
    check(
      "surfaceTint discard follows material and vertex RGB on a stationary caster",
      draws === 0 && light[0]! < 0.005 && light[1]! > 0.02 && light[2]! < 0.005 && light[3]! > 0.02,
      { light, draws },
    );
    world.setField(eye, Environment3D, "shadowCache", false);
    compareLighting("repainting the caster clears its previous shadow", painted, await capture(s));
  } finally {
    s.dispose();
  }
}
