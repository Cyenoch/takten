import { Camera2D, Camera3D } from "@takten/camera";
import { authoring as cameras } from "@takten/camera/authoring";
import { startLoop } from "@takten/core";
import {
  Billboard3D,
  Environment3D,
  Light3D,
  Model3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { RenderTarget2D, targetTexture } from "@takten/render";
import { ComponentRegistry, compileScene, parseDocument, spawnScene } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { addTransform, addTransform3D, Transform3D } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";
import { Effect } from "effect";

import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { GpuWorkCounter } from "./gpuWork";

async function roundTrip() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets } = s;
  try {
    const earlier = targetTexture(assets, "pattern");
    const portrait = targetTexture(assets, "portrait");
    world.set(s.camera, Camera2D, { layerMask: 1 });
    const source = world.spawn();
    addTransform(world, source, { x: 32, y: 32 });
    world.add(source, Camera2D, { order: -2, layerMask: 4, clearColor: 0 });
    world.add(source, RenderTarget2D, { texture: earlier, width: 64, height: 64, clearAlpha: 0 });
    for (const [i, tint] of [0x804020, 0x208040, 0x402080, 0x808080].entries()) {
      s.sprite("white", 16 + 32 * (i % 2), 16 + 32 * Math.floor(i / 2), 32, 32, 2, {
        tint,
        alpha: (i + 1) / 4,
      });
    }
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 1, order: -1, layerMask: 2 });
    world.add(camera, RenderTarget2D, { texture: portrait, width: 64, height: 64, clearAlpha: 0 });
    const plane = world.spawn();
    addTransform3D(world, plane, {});
    world.add(plane, Primitive3D, { kind: "plane", layer: 1 });
    world.add(plane, Surface3D, { kind: "basic", texture: earlier, alphaMode: "blend" });
    const reader = world.spawn();
    addTransform3D(world, reader, { z: 1 });
    world.add(reader, Billboard3D, { texture: portrait, layer: 1 });
    s.sprite("target:pattern", 32, 32, 64, 64);
    s.sprite("target:portrait", 96, 32, 64, 64);
    await Effect.runPromise(assets.whenLoaded());
    const compare = async (label: string) => {
      s.frame();
      const { at, png } = await s.pixels();
      const corners = (x: number) => [at(x + 8, 8), at(x + 56, 8), at(x + 8, 56), at(x + 56, 56)];
      const expected = corners(0);
      const actual = corners(64);
      shots[label] = png;
      check(
        label,
        close(expected, [
          [32, 16, 8],
          [16, 64, 32],
          [48, 24, 96],
          [128, 128, 128],
        ]) && close(actual, expected),
        { actual, expected },
      );
    };
    await compare("spatial-scene-plane");
    await compare("spatial-scene-repeat");
    world.set(plane, Primitive3D, { visible: false });
    s.frame();
    const cleared = (await s.pixels()).at(72, 8);
    check("spatial-scene-empty", close([cleared], [[0, 0, 0]]), cleared);
    world.remove(plane, Primitive3D);
    world.remove(plane, Surface3D);
    world.add(plane, Billboard3D, { texture: earlier, layer: 1 });
    world.set(camera, Transform3D, { x: 3, z: 0, qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
    s.frame();
    await compare("spatial-scene-billboard");
    await s.loseGpu();
    await compare("spatial-scene-restored");
  } finally {
    s.dispose();
  }
}

async function surfaces() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, layerMask: 3 });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 3 });
    world.add(sun, Light3D, { kind: "directional", layer: 1, color: 0xff0000, intensity: Math.PI });
    const shapes = (["box", "cylinder", "sphere", "plane"] as const).map((kind, index) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x: index - 1.5 });
      world.add(entity, Primitive3D, { kind });
      return entity;
    });
    const [box, cylinder, sphere, plane] = shapes;
    world.add(box!, Surface3D, { kind: "basic", color: 0x808080 });
    world.add(cylinder!, Surface3D, { kind: "standard" });
    world.add(sphere!, Surface3D, {
      kind: "physical",
      clearcoat: 1,
      clearcoatRoughness: 0.8,
      emissive: 0x004000,
    });
    world.add(plane!, Surface3D, {
      kind: "standard",
      emissive: 0x202080,
      emissiveMap: assets.texture("white"),
    });
    const hud = s.sprite("white", 8, 8, 8, 8, 3, { tint: 0xff00ff });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    let p = await s.pixels();
    shots["spatial-scene-lit"] = p.png;
    const lit = [p.at(16, 32), p.at(48, 32), p.at(80, 32), p.at(112, 32), p.at(8, 8)];
    check(
      "lit cylinder and coated sphere beside an unlit box and a single HUD",
      close(
        [lit[0]!, lit[4]!],
        [
          [128, 128, 128],
          [255, 0, 255],
        ],
      ) &&
        lit[1]![0]! > 220 &&
        lit[1]![1] === 0 &&
        lit[2]![0]! > 220 &&
        lit[2]![1]! > 40 &&
        lit[3]![2]! >= 126,
      lit,
    );
    const reference = p.all();
    world.destroyImmediate(cylinder!);
    world.destroyImmediate(hud);
    const registry = new ComponentRegistry({
      names: { layer: ["ground", "actors", "offscreen", "ui"] },
    }).use(transform, cameras, graphics, sprite);
    const file = "mixed.scene";
    const document = parseDocument(
      JSON.stringify({
        entities: {
          cylinder: {
            Transform3D: { x: -0.5 },
            Primitive3D: { kind: "cylinder" },
            Surface3D: { kind: "standard" },
          },
          hud: {
            Transform2D: { x: 8, y: 8, scaleX: 0.5, scaleY: 0.5 },
            Sprite: { layer: "ui", texture: "white", tint: "#ff00ff" },
          },
        },
      }),
      file,
      registry,
    );
    spawnScene(
      world,
      compileScene(file, {
        registry,
        documents: new Map([[file, document]]),
        resolveAsset: (kind, path) => assets.byPath(kind, path),
      }),
    );
    s.frame();
    const authored = (await s.pixels()).all();
    check(
      "a document and direct ECS creation draw the same cylinder and HUD",
      reference.every((value, i) => authored[i] === value),
      { bytes: reference.length },
    );
    world.set(camera, Camera3D, { layerMask: 1 });
    s.frame();
    p = await s.pixels();
    const dark = [p.at(16, 32), p.at(48, 32), p.at(80, 32), p.at(112, 32)];
    check(
      "a masked light leaves only unlit and emissive color",
      close(dark, [
        [128, 128, 128],
        [0, 0, 0],
        [0, 64, 0],
        [32, 32, 128],
      ]),
      dark,
    );
    world.add(camera, Environment3D, { exposure: 2 });
    s.frame();
    p = await s.pixels();
    const exposed = [p.at(16, 32), p.at(8, 8)];
    check(
      "linear exposure applies before HUD composition",
      close(exposed, [
        [176, 176, 176],
        [255, 0, 255],
      ]),
      exposed,
    );
    world.set(camera, Environment3D, { exposure: 1 });
    world.set(camera, Camera3D, { layerMask: 3 });
    world.set(sun, Transform3D, { x: -0.5, z: 2 });
    const illumination = async (kind: "point" | "spot" | "ambient", range: number) => {
      world.set(sun, Light3D, { kind, intensity: Math.PI, range, angle: 0.2 });
      s.frame();
      const image = await s.pixels();
      return [image.at(48, 32)[0]!, image.at(80, 32)[0]!] as const;
    };
    const near = await illumination("point", 1);
    const point = await illumination("point", 3);
    const spot = await illumination("spot", 3);
    const ambient = await illumination("ambient", 0);
    check(
      "changing one light respects point range, spot cone and uniform ambient light",
      near.every((v) => v === 0) &&
        point.every((v) => v > 60) &&
        spot[0] > 100 &&
        spot[1] === 0 &&
        ambient.every((v) => v > 180),
      { near, point, spot, ambient },
    );
  } finally {
    s.dispose();
  }
}

async function materialMaps() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, clearColor: 0x0000ff });
    const sun = world.spawn();
    addTransform3D(world, sun, {
      x: 1,
      z: 1,
      qy: Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(sun, Light3D, { kind: "directional", intensity: Math.PI });
    const panel = (x: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, scaleX: 2, scaleY: 2 });
      world.add(entity, Primitive3D, { kind: "plane" });
      return entity;
    };
    world.add(panel(-1), Surface3D, {
      kind: "basic",
      texture: assets.texture("frame"),
      alphaMode: "mask",
      color: 0xff4000,
    });
    world.add(panel(1), Surface3D, { kind: "standard", normalMap: assets.texture("slopes") });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    const { at } = await s.pixels();
    const mask = [at(8, 32), at(32, 32)];
    const normal = [at(80, 32), at(112, 32)];
    check(
      "a cutout exposes the background and opposite tangent slopes receive different light",
      close(mask, [
        [255, 64, 0],
        [0, 0, 255],
      ]) &&
        normal[0]![0]! > 220 &&
        normal[1]![0]! > 100 &&
        normal[1]![0]! < 175,
      { mask, normal },
    );
  } finally {
    s.dispose();
  }
}

async function shadows() {
  const counter = new GpuWorkCounter();
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world } = s;
  try {
    world.remove(s.camera, Camera2D);
    s.render.setQuality("medium");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    world.add(camera, Environment3D);
    const light = world.spawn();
    addTransform3D(world, light, {
      x: -3,
      z: 3,
      qy: -Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(light, Light3D, {
      kind: "directional",
      intensity: 3,
      castShadow: true,
      shadowSize: 5,
    });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 4, scaleY: 2 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    const box = world.spawn();
    addTransform3D(world, box, { x: -0.75, z: 0.75, scaleX: 0.45, scaleY: 0.45, scaleZ: 0.45 });
    world.add(box, Primitive3D, { castShadow: true });
    const sample = async () => {
      s.render.requestFrameDiagnostic();
      counter.take();
      s.frame();
      const work = counter.take();
      const { targetBytes, textureBytes } = s.render.consumeFrameDiagnostic()!.spatial!;
      const p = await s.pixels();
      return {
        shadow: p.at(64, 32)[0]!,
        lit: p.at(96, 32)[0]!,
        draws: work.draws,
        targetBytes,
        textureBytes,
      };
    };
    const shaded = await sample();
    world.set(wall, Primitive3D, { receiveShadow: false });
    const receiver = await sample();
    world.set(wall, Primitive3D, { receiveShadow: true });
    world.set(box, Primitive3D, { castShadow: false });
    const caster = await sample();
    world.set(box, Primitive3D, { castShadow: true });
    world.set(camera, Environment3D, { shadows: false });
    const disabled = await sample();
    world.set(camera, Environment3D, { shadows: true });
    s.render.setQuality("low");
    const low = await sample();
    s.render.setQuality("high");
    const high = await sample();
    world.destroyImmediate(light);
    const released = await sample();
    check(
      "the target budget counts the directional shadow attachments once until their light retires",
      high.targetBytes - released.targetBytes === 2048 * 2048 * (BACKEND === "webgl2" ? 8 : 4) &&
        high.textureBytes === released.textureBytes,
      { high, released },
    );
    check(
      "only an enabled directional shadow reaches the wall and submits a shadow draw",
      shaded.shadow < 10 &&
        shaded.lit > 150 &&
        [caster, receiver, disabled, low].every((p) => p.shadow > 150) &&
        disabled.draws < shaded.draws &&
        low.draws === disabled.draws &&
        high.shadow < 10 &&
        high.lit > 150,
      { shaded, receiver, caster, disabled, low, high },
    );
  } finally {
    counter.stop();
    s.dispose();
  }
}

type Interruption = "cube upload" | "program link" | "uniform lookup" | "attribute lookup";

async function interruptFirstEnvironmentFrame(s: Scene, phase: Interruption) {
  const gl = s.canvas.getContext("webgl2")!;
  const upload = gl.texImage2D;
  const link = gl.linkProgram;
  const parameter = gl.getProgramParameter;
  let recovery: Promise<void> | undefined;
  if (phase === "cube upload") {
    gl.texImage2D = new Proxy(upload, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        if (args[0] === gl.TEXTURE_CUBE_MAP_POSITIVE_X && args[2] === gl.RGBA16F)
          recovery ??= s.loseGpu();
        return result;
      },
    });
  } else if (phase === "program link") {
    gl.linkProgram = (program) => {
      link.call(gl, program);
      recovery ??= s.loseGpu();
    };
  } else {
    const count = phase === "uniform lookup" ? gl.ACTIVE_UNIFORMS : gl.ACTIVE_ATTRIBUTES;
    gl.getProgramParameter = (program, key) => {
      const result = parameter.call(gl, program, key);
      if (
        !recovery &&
        key === count &&
        result > 0 &&
        gl
          .getAttachedShaders(program)
          ?.some((shader) => gl.getShaderSource(shader)?.includes("#define SHADER_TYPE"))
      )
        recovery = s.loseGpu();
      return result;
    };
  }
  let next: (() => void) | undefined;
  const tick = () => {
    const frame = next;
    next = undefined;
    if (!frame) throw new Error("display loop stopped during context loss");
    frame();
  };
  const stop = startLoop(s.app, {
    now: () => performance.now(),
    requestFrame(frame) {
      next = frame;
      return 1;
    },
    cancelFrame() {
      next = undefined;
    },
  });
  try {
    tick();
    if (!recovery) throw new Error(`no ${phase} during environment setup`);
    const interrupted = await Effect.runPromise(Effect.flip(s.render.screenshot()));
    await recovery;
    tick();
    check(
      `the display loop resumes after loss during ${phase}`,
      !!next && interrupted.detail.includes("unavailable") && !gl.isContextLost(),
      interrupted.detail,
    );
  } finally {
    gl.texImage2D = upload;
    gl.linkProgram = link;
    gl.getProgramParameter = parameter;
    stop();
  }
}

async function reflections() {
  if (BACKEND === "webgl2") {
    for (const phase of [
      "program link",
      "uniform lookup",
      "attribute lookup",
      "cube upload",
    ] as const)
      await renderReflections(phase);
  } else await renderReflections();
}

async function renderReflections(phase?: Interruption) {
  const s = await makeApp(128, 64, {
    graphics3D: true,
    published: {
      files: { sky: "sky.png" },
      regions: {
        red: { page: "sky", x: 0, y: 0, width: 128, height: 64 },
        green: { page: "sky", x: 128, y: 0, width: 128, height: 64 },
      },
    },
    images() {
      const data = new Uint8ClampedArray(256 * 64 * 4);
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 256; x++) {
          const sky = x < 128 ? [200, 0, 0, 255] : [0, 180, 0, 255];
          data.set(y < 32 ? sky : [0, 0, 200, 255], 4 * (256 * y + x));
        }
      }
      return { data, width: 256, height: 64 };
    },
  });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    for (const [index, image] of ["red", "green"].entries()) {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: 3 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportX: index / 2,
        viewportWidth: 0.5,
      });
      world.add(camera, Environment3D, { image: assets.texture(image) });
    }
    for (const x of [-0.5, 0.5]) {
      const entity = world.spawn();
      addTransform3D(world, entity, { x });
      world.add(entity, Primitive3D, { kind: "sphere" });
      world.add(entity, Surface3D, {
        kind: "physical",
        metalness: 1,
        roughness: x > 0 ? 0.08 : 1,
        clearcoat: x > 0 ? 1 : 0,
      });
    }
    await Effect.runPromise(assets.whenLoaded());
    if (phase) await interruptFirstEnvironmentFrame(s, phase);
    else s.frame();
    const { at, png } = await s.pixels();
    const red = [at(16, 24), at(48, 24)];
    const green = [at(80, 24), at(112, 24)];
    const ground = [at(48, 40), at(112, 40)];
    const recovery = phase ? ` after interrupted ${phase}` : "";
    shots["spatial-scene-reflections"] = png;
    check(
      "each camera lights matte and coated spheres with its own environment" + recovery,
      red.every((rgb) => rgb[0]! > 70 && rgb[1]! < 3) &&
        green.every((rgb) => rgb[1]! > 70 && rgb[0]! < 3),
      { red, green, ground },
    );
    check(
      "atlas environments reflect the sky above and the blue ground below" + recovery,
      ground.every((rgb) => rgb[2]! > 160 && rgb[0]! < 10 && rgb[1]! < 10),
      ground,
    );
  } finally {
    s.dispose();
  }
}

async function repeatedProps() {
  const counter = new GpuWorkCounter();
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 8 });
    const entities = Array.from({ length: 128 }, (_, i) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x: (i % 16) - 7.5, y: 3.5 - Math.floor(i / 16) });
      world.add(entity, Primitive3D, { kind: "box" });
      world.add(entity, Surface3D, { kind: "basic", color: 0x0080ff });
      return entity;
    });
    s.frame();
    counter.take();
    s.render.requestFrameDiagnostic();
    s.frame();
    const grouped = counter.take();
    const diagnostic = s.render.consumeFrameDiagnostic();
    const batch = diagnostic?.spatial;
    // 128 matrices, one box with 24 positions/normals/UVs and 36 16-bit indices.
    check(
      "the frame reports submitted instances and one shared geometry",
      batch?.instances === 128 &&
        batch.geometryBytes === 128 * 64 + 24 * 32 + 36 * 2 &&
        batch.textureBytes === 0,
      { batch, draws: diagnostic?.stats.draws, uploadBytes: diagnostic?.stats.uploadBytes },
    );
    const view = await s.pixels();
    const colors = entities.map((_, i) => view.at(4 + 8 * (i % 16), 4 + 8 * Math.floor(i / 16)));
    check(
      "128 opaque props share a draw and all slots reach the display",
      grouped.draws < 10 &&
        close(
          colors,
          entities.map(() => [0, 128, 255]),
        ),
      { grouped, first: colors[0], last: colors.at(-1) },
    );
    world.set(entities[0]!, Surface3D, { color: 0xff4000 });
    world.destroyImmediate(entities[1]!);
    addTransform3D(world, entities[2]!, { x: 20 });
    s.frame();
    const p = await s.pixels();
    const edited = [4, 12, 20, 28].map((x) => p.at(x, 4));
    check(
      "editing, removing and moving one prop each leaves its neighbor intact",
      close(edited, [
        [255, 64, 0],
        [0, 0, 0],
        [0, 0, 0],
        [0, 128, 255],
      ]),
      edited,
    );
    for (const entity of entities.slice(3)) world.set(entity, Surface3D, { alphaMode: "blend" });
    counter.take();
    s.frame();
    const separate = counter.take();
    check("blended props keep independent submissions", separate.draws >= 125, {
      grouped,
      separate,
    });
  } finally {
    counter.stop();
    s.dispose();
  }
}

async function modelSlots() {
  const vertices = new Float32Array([
    -0.8, -0.8, 0, 0.8, -0.8, 0, 0, 0.8, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0,
  ]);
  const descriptor = {
    version: 1,
    scenes: ["Main", "Morph"],
    defaultScene: "Main",
    materials: ["Shell"],
    clips: [],
    nodeNames: ["Body", "Moving"],
    bounds: null,
    resources: [{ uri: "0.bin", path: "prop.glb.parts/abcdef/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      scenes: [
        { name: "Main", nodes: [0] },
        { name: "Morph", nodes: [1] },
      ],
      nodes: [
        { name: "Body", mesh: 0 },
        { name: "Moving", mesh: 1 },
      ],
      meshes: [
        { primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
        {
          weights: [5],
          primitives: [{ attributes: { POSITION: 0 }, material: 0, targets: [{ POSITION: 1 }] }],
        },
      ],
      extensionsUsed: ["KHR_materials_unlit"],
      materials: [
        {
          name: "Shell",
          extensions: { KHR_materials_unlit: {} },
          pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] },
        },
      ],
      accessors: [
        {
          componentType: 5126,
          type: "VEC3",
          count: 3,
          bufferView: 0,
          min: [-0.8, -0.8, 0],
          max: [0.8, 0.8, 0],
        },
        {
          componentType: 5126,
          type: "VEC3",
          count: 3,
          bufferView: 0,
          byteOffset: 36,
          min: [-1, 0, 0],
          max: [-1, 0, 0],
        },
      ],
      bufferViews: [{ buffer: 0, byteLength: vertices.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: vertices.byteLength }],
    },
  };
  const s = await makeApp(128, 64, {
    graphics3D: true,
    platform: {
      fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
      fetchBytes: () => Effect.succeed(new Uint8Array(vertices.buffer)),
    },
  });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const source = assets.asset("model3d", "prop.glb");
    const [left, right] = [-1, 1].map((x) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x });
      world.add(entity, Model3D, { source });
      return entity;
    });
    await Effect.runPromise(assets.whenLoaded());
    s.render.requestFrameDiagnostic();
    s.frame();
    const batch = s.render.consumeFrameDiagnostic()?.spatial;
    world.add(left!, Surface3D, { slot: "Shell", kind: "basic", color: 0x800040 });
    s.frame();
    const changed = await s.pixels();
    const pixels = [changed.at(32, 32), changed.at(96, 32)];
    world.remove(left!, Surface3D);
    s.frame();
    const original = await s.pixels();
    pixels.push(original.at(32, 32), original.at(96, 32));
    check(
      "a model slot override splits one instance and removing it restores the shared source",
      batch?.instances === 2 &&
        close(pixels, [
          [128, 0, 64],
          [0, 255, 0],
          [0, 255, 0],
          [0, 255, 0],
        ]),
      { pixels, batch },
    );
    // The undeformed triangle and its unit-weight target both lie outside the view.
    world.set(right!, Model3D, { scene: "Morph" });
    addTransform3D(world, right!, { x: 6.75 });
    s.frame();
    const edge = await s.pixels();
    const points = [edge.at(32, 32), edge.at(96, 32), edge.at(120, 32)];
    check(
      "an unbounded morph reaches the frustum edge after the batch splits",
      close(points, [
        [0, 255, 0],
        [0, 0, 0],
        [0, 255, 0],
      ]),
      points,
    );
  } finally {
    s.dispose();
  }
}

export const SPATIAL_SCENE_SUITES = {
  "spatial-scene-roundtrip": roundTrip,
  "spatial-scene-surfaces": surfaces,
  "spatial-scene-materials": materialMaps,
  "spatial-scene-shadows": shadows,
  "spatial-scene-environment": reflections,
  "spatial-scene-instances": repeatedProps,
  "spatial-scene-model": modelSlots,
};
