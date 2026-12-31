import type { ModelDescriptor3D } from "@takten/assets";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import {
  ColorAdjust,
  RenderTarget2D,
  surfaceHandle,
  targetTexture,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, ChildOf, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { makeApp, type Scene } from "./scene";

async function picture(s: Scene, name?: string) {
  s.render.requestFrameDiagnostic();
  s.frame();
  const report = s.render.consumeFrameDiagnostic()!;
  const image = await s.pixels("display");
  if (name) shots["outline-" + name] = image.png;
  const pixels = image.all();
  const pixel = (x: number, y: number) => {
    const i = (s.canvas.width * y + x) * 4;
    return [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!];
  };
  return { pixel, report, pixels };
}

const red = [255, 0, 0];
const green = [0, 255, 0];
const blue = [0, 0, 255];
const black = [0, 0, 0];

async function views(antialias: boolean) {
  const s = await makeApp(640, 160, { graphics3D: true, antialias });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = (x: number, height: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 5 });
      world.add(id, Camera3D, {
        projection: "orthographic",
        height,
        clearColor: 0,
        near: 0.1,
        far: 20,
        viewportX: x,
        viewportWidth: 0.5,
        layerMask: 1,
      });
      return id;
    };
    const left = eye(0, 4);
    const right = eye(0.5, 8);
    const plane = (x: number, z: number, color: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { x, z, scaleX: 2, scaleY: 2 });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color });
      return id;
    };
    const root = world.spawn();
    const target = plane(0, 0, 0x0000ff);
    const neighbor = plane(3, 0, 0x0000ff);
    world.relate(target, ChildOf, root);
    const idle = await picture(s);
    world.add(root, Outline3D, { color: 0xff0000, widthPixels: 8, scope: "subtree" });
    await Effect.runPromise(render.prepare("startup"));
    const name = antialias ? "msaa" : "single";
    const on = await picture(s, name);
    const colors = [
      on.pixel(199, 80),
      on.pixel(200, 80),
      on.pixel(207, 80),
      on.pixel(208, 80),
      on.pixel(499, 80),
      on.pixel(500, 80),
      on.pixel(507, 80),
      on.pixel(508, 80),
      on.pixel(239, 80),
      on.pixel(240, 80),
      // From (199, 40) the corner is sqrt(72) pixels away. The outer
      // pixel covers 9 - sqrt(72) in linear light, or sRGB 190.
      on.pixel(205, 34),
      on.pixel(207, 32),
    ];
    check(
      name + " keeps eight physical pixels in both views and selects one instance",
      close(colors, [
        blue,
        red,
        red,
        black,
        blue,
        red,
        red,
        black,
        black,
        blue,
        [190, 0, 0],
        black,
      ]),
      colors,
    );
    const wall = plane(1, 1, 0x00ff00);
    const blocked = await picture(s, name + "-blocked");
    const samples = [blocked.pixel(207, 80), blocked.pixel(507, 80), blocked.pixel(112, 80)];
    check(
      name + " keeps the opaque foreground in both views",
      close(samples, [green, green, red]),
      samples,
    );
    world.set(wall, Transform3D, { x: 0, scaleX: 3, scaleY: 3 });
    const hidden = await picture(s);
    world.set(root, Outline3D, { occludedOpacity: 0.5 });
    const through = await picture(s, name + "-occluded");
    const cover = [
      hidden.pixel(204, 80),
      through.pixel(204, 80),
      through.pixel(160, 80),
      through.pixel(502, 80),
    ];
    check(
      name + " uses absolute hidden opacity over linear color",
      close(cover, [green, [188, 188, 0], green, [188, 188, 0]]),
      cover,
    );
    // The destination is bare background. Only a depth test at the selected
    // sample can detect this same-size, nearly coplanar occluder.
    world.set(wall, Transform3D, { z: 0.001, scaleX: 2, scaleY: 2 });
    world.set(root, Outline3D, { occludedOpacity: 0 });
    const contact = await picture(s);
    const touching = [contact.pixel(199, 80), contact.pixel(201, 80), contact.pixel(501, 80)];
    check(
      name + " keeps a one-millimeter foreground gap occluded",
      close(touching, [green, black, black]),
      touching,
    );
    world.destroyImmediate(wall);
    world.set(root, Outline3D, { widthPixels: 12 });
    world.set(right, Camera3D, { layerMask: 2 });
    world.set(left, Camera3D, { order: 2 });
    const changed = await picture(s);
    const split = [changed.pixel(211, 80), changed.pixel(212, 80), changed.pixel(501, 80)];
    check(
      name + " changes width and camera order independently",
      close(split, [red, black, black]),
      split,
    );
    world.set(right, Camera3D, { layerMask: 1 });
    world.set(left, Camera3D, { order: 0 });
    world.set(target, Surface3D, { alphaMode: "mask", opacity: 0.2, alphaCutoff: 0.4 });
    world.set(neighbor, Surface3D, { alphaMode: "mask", opacity: 0.8, alphaCutoff: 0.4 });
    const masked = await picture(s);
    const mask = [
      masked.pixel(111, 80),
      masked.pixel(160, 80),
      masked.pixel(204, 80),
      masked.pixel(260, 80),
    ];
    check(
      name + " honors the masked instance's own cutoff",
      close(mask, [black, black, black, blue]),
      mask,
    );
    world.set(target, Surface3D, { opacity: 1 });
    const shown = await picture(s);
    check(
      name + " follows the changed per-instance opacity",
      close([shown.pixel(209, 80)], [red]),
      shown.pixel(209, 80),
    );
    world.add(target, Cutaway3D, { group: 1, mode: "clip", feather: 0 });
    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("Expected a spatial renderer");
    const main = { world: "game" as const, entity: left, seat: 0 };
    spatial.setCutaway(main, {
      groups: 1,
      at: { x: 0, y: 0, z: -1 },
      radiusPixels: 70,
      fadeSeconds: 0,
    });
    const cut = await picture(s);
    check(
      name + " clips the mask in the affected camera only",
      close([cut.pixel(205, 80), cut.pixel(505, 80)], [black, red]),
      [cut.pixel(205, 80), cut.pixel(505, 80)],
    );
    spatial.setCutaway(main);
    world.remove(target, Cutaway3D);
    world.add(left, ColorAdjust, { saturation: 0 });
    const grade = await picture(s);
    const gray = grade.pixel(205, 80);
    check(
      name + " grades the line before output only in the first view",
      gray[0]! > 40 &&
        Math.max(...gray) - Math.min(...gray) < 3 &&
        close([grade.pixel(505, 80)], [red]),
      [gray, grade.pixel(505, 80)],
    );
    world.remove(left, ColorAdjust);
    world.remove(root, Outline3D);
    world.set(target, Surface3D, { alphaMode: "opaque" });
    world.set(neighbor, Surface3D, { alphaMode: "opaque", opacity: 1 });
    const after = await picture(s);
    const memory = (snapshot: typeof idle) =>
      snapshot.report.resources!.views.map((entry) => entry.intermediateBytes);
    const baseline = memory(idle),
      active = memory(on),
      released = memory(after);
    check(
      name + " accounts for both fields and releases them after deselection",
      baseline.length === 2 &&
        baseline.every((v, i) => active[i]! > v && released[i] === v) &&
        after.pixels.every((value, i) => value === idle.pixels[i]),
      { baseline, active, released },
    );
  } finally {
    s.dispose();
  }
}

declare const TEST_UNLIT_SHUTTER: SurfaceProgram;
declare const TEST_PERFORATED: SurfaceProgram;

async function programmedCoverage() {
  const s = await makeApp(240, 160, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 5 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
    const lamp = world.spawn();
    addTransform3D(world, lamp);
    world.add(lamp, Light3D, { kind: "ambient", intensity: 2 });
    const panel = world.spawn();
    addTransform3D(world, panel);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { color: 0x0000ff, alphaCutoff: 0.25 });
    world.add(panel, Outline3D, { widthPixels: 4, color: 0xff0000 });
    world.flush();
    if (render.spatial.kind !== "rendered") throw new Error("Expected spatial rendering");
    for (const shader of [TEST_UNLIT_SHUTTER, TEST_PERFORATED]) {
      const mask = shader.lighting === "unlit";
      world.set(panel, Surface3D, {
        shader: surfaceHandle(shader),
        alphaMode: mask ? "mask" : "opaque",
      });
      const binding = render.spatial.bindUniforms({ world: "game", entity: panel }, shader);
      binding.commit({ uniforms: mask ? { gap: 0.22 } : {} });
      const image = await picture(s, "coverage-" + shader.lighting);
      const gap = [image.pixel(132, 64), image.pixel(132, 80), image.pixel(132, 95)];
      check(
        shader.lighting + " uses the submitted shader's aperture",
        close(gap, [red, black, red]),
        gap,
      );
      if (mask) {
        binding.commit({ uniforms: { gap: 0 } });
        const sealed = await picture(s);
        check(
          "changing a uniform closes the selected aperture immediately",
          close([sealed.pixel(132, 64), sealed.pixel(132, 80)], [blue, blue]),
          [sealed.pixel(132, 64), sealed.pixel(132, 80)],
        );
      }
    }
  } finally {
    s.dispose();
  }
}

async function highDensity() {
  const s = await makeApp(1600, 80, { graphics3D: true, dpr: 2 });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
    const selected = world.spawn();
    addTransform3D(world, selected, { x: 10 });
    world.add(selected, Primitive3D, { kind: "plane" });
    world.add(selected, Surface3D, { kind: "basic", color: 0x0000ff });
    world.add(selected, Outline3D, { color: 0xff0000, widthPixels: 12 });
    render.requestFrameDiagnostic();
    s.frame();
    const view = render.consumeFrameDiagnostic()!.resources!.views[0]!;
    const image = await s.pixels("display");
    shots["outline-dpr2"] = image.png;
    // The fixture samples the displayed picture at logical resolution.
    const samples = (rgba: Uint8ClampedArray, points: number[]) =>
      points.map((x) => Array.from(rgba.subarray(4 * (40 * 1600 + x), 4 * (40 * 1600 + x) + 3)));
    const high = samples(image.all(), [1219, 1220, 1225, 1226]);
    check(
      "twelve physical pixels at 2x beyond device column 2048",
      view.physicalWidth === 3200 && close(high, [blue, red, red, black]),
      { high, width: view.physicalWidth },
    );
    world.set(selected, Outline3D, { widthPixels: 127 });
    s.frame();
    const maximum = samples((await s.pixels("display")).all(), [1150, 1117, 1115, 1282, 1284]);
    check(
      "all seven hops reach the maximum width without byte overflow",
      close(maximum, [red, red, black, red, black]),
      maximum,
    );
    world.set(selected, Transform3D, { x: 20 });
    s.frame();
    const border = samples((await s.pixels("display")).all(), [0, 1550, 1599]);
    check(
      "seeds reaching the viewport boundary never wrap to the other edge",
      close(border, [black, red, blue]),
      border,
    );
  } finally {
    s.dispose();
  }
}

async function priority() {
  const s = await makeApp(192, 128, { graphics3D: true, presentationEntities: 16 });
  const { world, app, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { fovY: Math.PI / 2, clearColor: 0 });
    const panel = (space: typeof world, x: number, color: number) => {
      const id = space.spawn();
      addTransform3D(space, id, { x, scaleX: 2, scaleY: 2 });
      space.add(id, Primitive3D, { kind: "plane" });
      space.add(id, Surface3D, { kind: "basic", color: 0x0000ff });
      space.add(id, Outline3D, { color, widthPixels: 7.5 });
      return id;
    };
    const left = panel(world, -1.25, 0xff0000);
    const right = panel(world, 1.3125, 0x00ff00);
    const first = await picture(s, "tie");
    const middle = [first.pixel(95, 64), first.pixel(96, 64), first.pixel(97, 64)];
    const edge = [
      first.pixel(51, 64),
      first.pixel(52, 64),
      first.pixel(53, 64),
      first.pixel(60, 64),
    ];
    check(
      "equal distances favor the lower owner while nearer pixels retain their style",
      close(middle, [red, red, green]) && close(edge, [black, [188, 0, 0], red, blue]),
      { middle, edge },
    );
    world.set(right, Outline3D, { priority: 2 });
    const ranked = await picture(s);
    const line = [ranked.pixel(95, 64), ranked.pixel(96, 64), ranked.pixel(97, 64)];
    check("priority resolves just the equidistant pixel", close(line, [red, green, green]), line);
    world.destroyImmediate(right);
    const local = panel(app.presentation, 1.3125, 0x00ff00);
    const worlds = await picture(s);
    const pair = [worlds.pixel(96, 64), worlds.pixel(97, 64)];
    check(
      "game selection wins equal priority over the presentation World",
      close(pair, [red, green]),
      pair,
    );
    app.presentation.destroyImmediate(local);
    world.set(left, Transform3D, { x: 0 });
    world.set(eye, Transform3D, { z: 8 });
    world.set(left, Outline3D, { widthPixels: 1 });
    const thin = await picture(s);
    world.set(left, Outline3D, { widthPixels: 2 });
    const thicker = await picture(s);
    const widths = [
      thin.pixel(103, 64),
      thin.pixel(104, 64),
      thin.pixel(105, 64),
      thicker.pixel(105, 64),
      thicker.pixel(106, 64),
    ];
    const delta =
      thicker.report.resources!.views[0]!.intermediateBytes -
      thin.report.resources!.views[0]!.intermediateBytes;
    check(
      "the first pixel needs only one field, with a second for wider strokes",
      close(widths, [blue, red, black, red, black]) && delta === 192 * 128 * 4,
      { widths, delta },
    );
    world.add(eye, Environment3D, { toneMapping: "aces", exposure: 0.25 });
    world.set(left, Primitive3D, { edgeShadow: true });
    world.set(left, Outline3D, { color: 0xffd452, widthPixels: 8 });
    const mapped = await picture(s);
    const resolved = [mapped.pixel(104, 64), mapped.pixel(111, 64), mapped.pixel(112, 64)];
    check(
      "edge shadows and exposure precede the authored outline color",
      close(resolved, [[255, 212, 82], [255, 212, 82], black]),
      resolved,
    );
    const restored = world.snapshot();
    world.remove(left, Outline3D);
    s.frame();
    world.restore(restored);
    const replay = await picture(s);
    check(
      "restoring an earlier selection reproduces its display",
      replay.pixels.every((v, i) => v === mapped.pixels[i]),
      resolved,
    );
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const recovered = await picture(s);
    check(
      "restored devices rebuild the current outline and pose",
      recovered.pixels.every((v, i) => v === mapped.pixels[i]),
      { samples: recovered.pixel(110, 64), compiled: recovered.report.stats.programsCompiled },
    );
  } finally {
    s.dispose();
  }
}

async function portrait() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets } = s;
  try {
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, order: -1 });
    const texture = targetTexture(assets, "outline");
    world.add(eye, RenderTarget2D, {
      texture,
      width: 64,
      height: 64,
      clearAlpha: 0,
      everyFrames: 4,
    });
    const panel = world.spawn();
    addTransform3D(world, panel);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0x0000ff });
    world.add(panel, Outline3D, { color: 0xff0000, widthPixels: 4, opacity: 0.5 });
    s.sprite("white", 96, 32, 64, 64);
    for (const x of [32, 96]) s.sprite("target:outline", x, 32, 64, 64);
    await Effect.runPromise(assets.whenLoaded());
    const first = await picture(s, "portrait");
    const alpha = [
      first.pixel(49, 32),
      first.pixel(113, 32),
      first.pixel(52, 32),
      first.pixel(116, 32),
    ];
    check(
      "transparent portraits preserve premultiplied coverage over black and white",
      close(alpha, [[128, 0, 0], [255, 127, 127], black, [255, 255, 255]]),
      alpha,
    );
    world.remove(panel, Outline3D);
    const held = await picture(s);
    const bill = first.report.spatial!.targetBytes;
    check(
      "a held portrait keeps its image without resubmitting the mask",
      first.pixels.every((v, i) => v === held.pixels[i]) &&
        held.report.spatial!.views[0]!.draws === 0 &&
        held.report.spatial!.targetBytes === bill,
      { bill, held: held.report.spatial!.targetBytes },
    );
    world.setField(eye, RenderTarget2D, "everyFrames", 0);
    const frozen = await picture(s);
    check(
      "a permanently frozen portrait drops the mask and color targets after publishing",
      first.pixels.every((value, i) => value === frozen.pixels[i]) &&
        frozen.report.spatial!.views[0]!.draws === 0 &&
        frozen.report.spatial!.targetBytes === 0,
      { bill, frozen: frozen.report.spatial!.targetBytes },
    );
    world.set(eye, RenderTarget2D, { width: 128 });
    const resize = await picture(s);
    const resized = [resize.pixel(49, 32), resize.pixel(113, 32)];
    check(
      "a resized portrait drops the old selection targets and refreshes immediately",
      close(resized, [black, [255, 255, 255]]) && resize.report.spatial!.views[0]!.refreshed,
      { resized, bytes: resize.report.spatial!.targetBytes },
    );
  } finally {
    s.dispose();
  }
}

async function parts() {
  const path = "panel.glb";
  const positions = new Float32Array([
    -1, -0.5, 0, 0, -0.5, 0, 0, 0.5, 0, -1, 0.5, 0, 1, -0.5, 0, 1, 0.5, 0,
  ]);
  const indices = new Uint16Array([0, 1, 2, 1, 4, 5, 1, 5, 2, 0, 2, 3]);
  const data = new Uint8Array(positions.byteLength + indices.byteLength);
  data.set(new Uint8Array(positions.buffer));
  data.set(new Uint8Array(indices.buffer), positions.byteLength);
  const descriptor: ModelDescriptor3D = {
    version: 1,
    bufferBytes: data.byteLength,
    decodedBufferBytes: data.byteLength,
    scenes: ["Main"],
    defaultScene: "Main",
    materials: ["Paint"],
    clips: [],
    nodeNames: ["Panel"],
    bounds: null,
    resources: [{ uri: "0.bin", path: path + ".parts/abcd/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scenes: [{ name: "Main", nodes: [0] }],
      nodes: [{ name: "panel", mesh: 0 }],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0 },
              indices: 1,
              material: 0,
              extras: {
                taktenParts: [
                  { part: "left", start: 0, count: 3 },
                  { part: "right", start: 3, count: 6 },
                  { part: "left", start: 9, count: 3 },
                ],
              },
            },
          ],
        },
      ],
      materials: [
        {
          name: "Paint",
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 1] },
        },
      ],
      accessors: [
        {
          componentType: 5126,
          type: "VEC3",
          count: 6,
          bufferView: 0,
          min: [-1, -0.5, 0],
          max: [1, 0.5, 0],
        },
        { componentType: 5123, type: "SCALAR", count: 12, bufferView: 1 },
      ],
      bufferViews: [
        { buffer: 0, byteLength: positions.byteLength },
        { buffer: 0, byteOffset: positions.byteLength, byteLength: indices.byteLength },
      ],
      buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
    },
  };
  const s = await makeApp(320, 128, {
    graphics3D: true,
    antialias: false,
    platform: {
      fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
      fetchBytes: () => Effect.succeed(data),
    },
  });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4, clearColor: 0 });
    const source = assets.asset("model3d", path);
    const model = (x: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x });
      world.add(entity, Model3D, { source });
      return entity;
    };
    model(-2);
    const selected = model(2);
    world.add(selected, Outline3D, { part: "left", color: 0xff0000, widthPixels: 4 });
    await Effect.runPromise(assets.whenLoaded());
    const left = await picture(s, "merged-left");
    const sample = [
      left.pixel(60, 64),
      left.pixel(189, 64),
      left.pixel(204, 46),
      left.pixel(204, 81),
      left.pixel(244, 46),
      left.pixel(258, 64),
      left.pixel(245, 64),
    ];
    check(
      "disjoint spans form one side of one occurrence in a shared draw",
      close(sample, [black, red, red, red, black, black, blue]),
      sample,
    );
    world.set(selected, Outline3D, { part: "right" });
    const right = await picture(s, "merged-right");
    const swap = [
      right.pixel(189, 64),
      right.pixel(204, 46),
      right.pixel(244, 46),
      right.pixel(258, 64),
    ];
    check(
      "switching the selected part preserves the rest of the shared source",
      close(swap, [black, black, red, red]),
      swap,
    );
  } finally {
    s.dispose();
  }
}

async function pose() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(256, 128, { graphics3D: true, published, antialias: false });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 10 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4, far: 30, clearColor: 0 });
    world.add(eye, Environment3D, { toneMapping: "linear", shadows: false });
    const lamp = world.spawn();
    addTransform3D(world, lamp);
    world.add(lamp, Light3D, { kind: "ambient", intensity: 2 });
    const actor = world.spawn();
    addTransform3D(world, actor, {
      x: 0.2,
      y: -0.65,
      z: 1.6,
      qy: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 0.017,
      scaleY: 0.017,
      scaleZ: 0.017,
    });
    world.add(actor, Model3D, { source: assets.asset("model3d", "Fox.glb") });
    world.add(actor, ModelAnimation3D, { clip: "Walk", playing: false });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(s.render.prepare("startup"));
    let previous: Uint8ClampedArray | undefined;
    for (const seconds of [0, 0.25]) {
      world.set(actor, ModelAnimation3D, { seconds });
      const bare = await picture(s);
      world.add(actor, Outline3D, { color: 0xff00ff, widthPixels: 3 });
      const active = await picture(s, "walk-" + seconds);
      let exterior = 0,
        interior = 0,
        moved = 0;
      for (let i = 0; i < active.pixels.length; i += 4) {
        const line =
          active.pixels[i]! > 240 && active.pixels[i + 1]! < 10 && active.pixels[i + 2]! > 240;
        if (!line) continue;
        if (bare.pixels[i]! + bare.pixels[i + 1]! + bare.pixels[i + 2]! > 0) interior++;
        else exterior++;
        if (previous && previous[i + 2]! < 240) moved++;
      }
      const cost = active.report.spatial!;
      check(
        "the selected skinned pose at " + seconds + "s follows the visible actor",
        interior === 0 &&
          exterior > 100 &&
          (!previous || moved > 10) &&
          cost.skinnedVertices === bare.report.spatial!.skinnedVertices &&
          cost.paletteUploads === bare.report.spatial!.paletteUploads,
        { interior, exterior, moved, vertices: cost.skinnedVertices, uploads: cost.paletteUploads },
      );
      world.set(actor, Outline3D, { occludedOpacity: 1 });
      const all = await picture(s);
      const mismatch = all.pixels.findIndex((value, i) => value !== active.pixels[i]);
      check(
        "the isolated pose at " + seconds + "s never occludes its own silhouette",
        mismatch === -1,
        { mismatch },
      );
      previous = active.pixels;
      world.remove(actor, Outline3D);
    }
  } finally {
    s.dispose();
  }
}

export async function checkOutlines() {
  await views(false);
  await views(true);
  await parts();
  await pose();
  await portrait();
  await highDensity();
  await programmedCoverage();
  await priority();
}
