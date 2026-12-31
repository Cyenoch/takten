import { VisualEffects, visualEffectsPlugin, type VfxDoc } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import { authoring as cameras } from "@takten/camera/authoring";
import { startLoop } from "@takten/core";
import {
  Billboard3D,
  bindParticles3D,
  Cutaway3D,
  Environment3D,
  Fog3D,
  Light3D,
  Model3D,
  Primitive3D,
  Sky3D,
  Surface3D,
} from "@takten/graphics3d";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import {
  BlendMode,
  Bloom,
  ColorAdjust,
  RenderTarget2D,
  surfaceHandle,
  type SurfaceProgram,
  targetTexture,
  Tonemap,
} from "@takten/render";
import { ComponentRegistry, compileScene, parseDocument, spawnScene } from "@takten/scene";
import { authoring as sprite } from "@takten/sprite/authoring";
import { addTransform, addTransform3D, Transform3D } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";
import { Effect } from "effect";
import { GCSystem, Ticker } from "pixi.js";
import { Mesh, MeshLambertMaterial, MeshStandardMaterial, PlaneGeometry } from "three";
import type { PixiRender } from "../src/index";

import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { GpuWorkCounter } from "./gpuWork";
import { imageAt } from "./images";
import { cascadedShadows, localShadows } from "./spatialShadowChecks";
import { spatialIndoor } from "./spatialIndoor";

declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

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
    world.add(camera, Environment3D, { exposure: 2, toneMapping: "linear" });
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

function checkLocalBlock(gl: WebGL2RenderingContext, program: WebGLProgram) {
  const index = gl.getUniformBlockIndex(program, "TkLocalLights");
  if (index === gl.INVALID_INDEX) {
    check("a lit receiver uses a WebGL2 local light block", false, index);
    return;
  }
  const bytes = gl.getActiveUniformBlockParameter(program, index, gl.UNIFORM_BLOCK_DATA_SIZE);
  const fields: Uint32Array = gl.getActiveUniformBlockParameter(
    program,
    index,
    gl.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES,
  );
  const offsets = gl.getActiveUniforms(program, fields, gl.UNIFORM_OFFSET);
  const strides = gl.getActiveUniforms(program, fields, gl.UNIFORM_ARRAY_STRIDE);
  const layout = Array.from(fields, (field, i) => {
    const { name, size, type } = gl.getActiveUniform(program, field)!;
    return { name, size, type, offset: offsets[i], stride: strides[i] };
  });
  check(
    "the std140 block holds counts, 16 local lights and the active view outside the default block",
    bytes === 1120 &&
      layout.length === 3 &&
      layout.some(
        (f) => f.offset === 1040 && f.stride === 16 && f.type === gl.FLOAT_VEC4 && f.size === 5,
      ) &&
      layout.some((f) => f.offset === 0 && f.type === gl.FLOAT_VEC4 && f.size === 1) &&
      layout.some(
        (f) => f.offset === 16 && f.stride === 16 && f.type === gl.FLOAT_VEC4 && f.size === 64,
      ) &&
      gl.getUniformLocation(program, "tkLocalCounts") === null &&
      gl.getUniformLocation(program, "tkLocalData[0]") === null &&
      gl.getUniformLocation(program, "tkLocalView[0]") === null,
    { bytes, layout },
  );
}

async function localLightHelpers(s: Scene) {
  const gl = s.canvas.getContext("webgl2")!;
  const render = s.render as PixiRender;
  // Capture the actual display before yielding. A screenshot intentionally omits editor draws.
  function display() {
    s.frame();
    const previous = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const row = new Uint8Array(17 * 4);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    try {
      gl.readPixels(24, 32, 17, 1, gl.RGBA, gl.UNSIGNED_BYTE, row);
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previous);
    }
    return [Array.from(row.subarray(0, 3)), Array.from(row.subarray(64, 67))];
  }
  const bare = display();
  const standard = new MeshStandardMaterial();
  const native = new MeshLambertMaterial();
  native.onBeforeCompile = (stage) => {
    stage.fragmentShader = "#define EDITOR_PREVIEW\n" + stage.fragmentShader;
  };
  const helper = new Mesh<PlaneGeometry, MeshStandardMaterial | MeshLambertMaterial>(
    new PlaneGeometry(0.375, 0.5),
    standard,
  );
  helper.position.set(0.25, 0, 0.5);
  const lit = (color: number[]) => color[0]! > 100 && color[1]! > 100 && color[2] === 0;
  let detach: (() => void) | undefined;
  try {
    render.setSpatialOverlay((scene) => {
      scene.add(helper);
      return () => scene.remove(helper);
    });
    const overlay = display();
    const capture = await s.pixels();
    const shot = [capture.at(24, 32), capture.at(40, 32)];
    render.setSpatialOverlay(undefined);
    helper.material = native;
    detach = render.addSpatialOverlay((scene) => {
      scene.add(helper);
      return () => scene.remove(helper);
    });
    const inspector = display();
    detach();
    detach = undefined;
    const overrides = [standard, native].map((material) => {
      render.setSpatialOverlay((scene) => {
        const was = scene.overrideMaterial;
        scene.overrideMaterial = material;
        return () => {
          scene.overrideMaterial = was;
        };
      });
      return display();
    });
    render.setSpatialOverlay(undefined);
    const restored = display();
    const error = gl.getError();
    check(
      "local lights reach late helpers, native inspectors and material overrides once, and captures exclude helpers",
      !helper.parent &&
        error === gl.NO_ERROR &&
        bare.every(lit) &&
        overlay.every(lit) &&
        inspector.every(lit) &&
        !close(overlay, bare) &&
        !close(inspector, bare) &&
        overrides.every((row) => row.every(lit)) &&
        close([overlay[0]!, inspector[0]!], [bare[0]!, bare[0]!]) &&
        close(restored, bare) &&
        close(shot, bare),
      { bare, overlay, inspector, overrides, restored, shot, error },
    );
  } finally {
    detach?.();
    render.setSpatialOverlay(undefined);
    helper.geometry.dispose();
    standard.dispose();
    native.dispose();
  }
}

async function localLightChanges() {
  const s = await makeApp(64, 64, { graphics3D: "presentation", presentationEntities: 64 });
  const { render } = s;
  const world = s.app.presentation;
  const counter = new GpuWorkCounter();
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const wall = world.spawn();
    addTransform3D(world, wall);
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D);
    const add = (
      layer: number,
      kind: "point" | "spot" | "directional" | "hemisphere",
      color: number,
      intensity: number,
    ) => {
      const light = world.spawn();
      addTransform3D(world, light, { z: 2 });
      world.add(light, Light3D, { layer, kind, color, groundColor: color, intensity });
    };
    add(1, "point", 0xff0000, 4);
    add(1, "spot", 0x00ff00, 4);
    add(2, "point", 0x0000ff, 4);
    for (let i = 0; i < 8; i++) {
      add(3, "point", 0xff0000, 0.5);
      add(3, "spot", 0x00ff00, 0.5);
    }
    const sample = async (layer: number) => {
      world.set(camera, Camera3D, { layerMask: 1 | (1 << layer) });
      counter.take();
      s.frame();
      const { pipelines } = counter.take();
      const rgb = (await s.pixels()).at(32, 32).slice(0, 3);
      return { rgb, pipelines };
    };
    const first = await sample(1);
    const one = await sample(2);
    const full = await sample(3);
    const dark = await sample(0);
    const back = await sample(1);
    check(
      "point and spot contributions track all 16 visible local lights and clear at zero",
      first.rgb[0]! > 120 &&
        first.rgb[1]! > 120 &&
        first.rgb[2] === 0 &&
        one.rgb[0] === 0 &&
        one.rgb[1] === 0 &&
        one.rgb[2]! > 120 &&
        close([full.rgb, dark.rgb, back.rgb], [first.rgb, [0, 0, 0], first.rgb]),
      { first, one, full, dark, back },
    );
    check(
      "changing the visible point and spot roster reuses warmed lighting programs",
      [one, full, dark, back].every((sample) => sample.pipelines === 0),
      { first, one, full, dark, back },
    );
    if (BACKEND === "webgl2") await localLightHelpers(s);
    for (let i = 0; i < 9; i++) add(4, "directional", 0xff0000, i === 8 ? 1 : 0);
    for (let i = 0; i < 5; i++) add(4, "hemisphere", 0x0000ff, i === 4 ? 1 : 0);
    const sky = await sample(4);
    check(
      "the ninth directional light and fifth hemisphere light still reach the receiver",
      sky.rgb[0]! > 120 && sky.rgb[1] === 0 && sky.rgb[2]! > 120,
      sky,
    );
    world.add(camera, Environment3D, { aoStrength: 1, toneMapping: "linear" });
    const lit = await sample(1);
    const blue = await sample(2);
    const unlit = await sample(0);
    const again = await sample(1);
    check(
      "with AO, both the prepass and forward lighting stay warm across local light changes",
      close([lit.rgb, blue.rgb, unlit.rgb, again.rgb], [first.rgb, one.rgb, dark.rgb, first.rgb]) &&
        [blue, unlit, again].every((sample) => sample.pipelines === 0),
      { lit, blue, unlit, again },
    );
    if (BACKEND === "webgl2") {
      // Activate the complete atmosphere layout before inspecting native std140 offsets.
      world.add(camera, Fog3D, { mode: "distance", density: 12, color: 0x0000ff });
      const fog = await sample(1);
      world.set(camera, Fog3D, { density: 0 });
      const clear = await sample(1);
      check(
        "the light block applies and clears view fog while preserving direct light",
        close([fog.rgb, clear.rgb], [[0, 0, 255], first.rgb]) && clear.pipelines === 0,
        { fog, clear, first },
      );
      // The directional and hemisphere layout has already been used with a different receiver.
      world.set(wall, Surface3D, { kind: "physical" });
      await sample(4);
      world.set(wall, Surface3D, { kind: "standard" });
      const panel = world.spawn();
      addTransform3D(world, panel, { x: 0.7, z: 0.1, scaleX: 0.4 });
      world.add(panel, Primitive3D, { kind: "plane" });
      world.add(panel, Surface3D, { alphaMode: "mask" });
      await sample(1);
      const gl = s.canvas.getContext("webgl2")!;
      const link = gl.linkProgram;
      const parameters = gl.getProgramParameter;
      const linked = new Set<WebGLProgram>();
      let submitted: number | undefined;
      gl.linkProgram = (program) => {
        link.call(gl, program);
        linked.add(program);
      };
      gl.getProgramParameter = (program, key) => {
        if (key === gl.ACTIVE_UNIFORMS && linked.has(program)) submitted ??= linked.size;
        return parameters.call(gl, program, key);
      };
      try {
        const changed = await sample(4);
        const stable = await sample(4);
        check(
          "new receivers under familiar lights link together before the first reflection",
          submitted === 2 &&
            linked.size === 2 &&
            stable.pipelines === 0 &&
            close([changed.rgb, stable.rgb], [sky.rgb, sky.rgb]),
          { submitted, links: linked.size, changed, stable },
        );
        for (const program of linked) checkLocalBlock(gl, program);
      } finally {
        gl.linkProgram = link;
        gl.getProgramParameter = parameters;
      }
      const write = gl.bufferSubData;
      let uploads = 0;
      gl.bufferSubData = function (target, _offset, data) {
        if (target === gl.UNIFORM_BUFFER && data.byteLength === 1120) uploads++;
        Reflect.apply(write, gl, arguments);
      };
      try {
        s.frame();
      } finally {
        gl.bufferSubData = write;
      }
      const error = gl.getError();
      check(
        "the solid and masked receivers share one local-light upload across the geometry and color passes",
        uploads === 1 && error === gl.NO_ERROR,
        { uploads, error },
      );
      await s.loseGpu();
      const redGreen = await sample(1);
      const recoveredBlue = await sample(2);
      check(
        "a restored WebGL context recreates the table and follows the active view",
        close([redGreen.rgb, recoveredBlue.rgb], [first.rgb, one.rgb]) &&
          recoveredBlue.pipelines === 0,
        { redGreen, recoveredBlue },
      );
    }
  } finally {
    counter.stop();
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

async function edgeShadow() {
  const counter = new GpuWorkCounter();
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, clearColor: 0xffffff });
    const panel = (x: number, y: number, z: number, w: number, h: number) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, y, z, scaleX: w, scaleY: h });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, { kind: "basic", color: 0x4080b0 });
      return entity;
    };
    const actor = panel(-0.5, 0, 0, 1, 1);
    const weapon = panel(0.125, 0, 0.1, 0.75, 0.25);
    panel(1.25, 0, 0, 0.5, 0.5);
    const cover = panel(-1, 0.25, 1, 0.5, 0.25);
    world.set(cover, Surface3D, { color: 0xfff080 });
    const frame = assets.texture("frame");
    await Effect.runPromise(assets.whenLoaded());
    const sample = async () => {
      s.frame();
      const shot = await s.pixels();
      const rgba = shot.all();
      return { png: shot.png, red: (x: number, y: number) => rgba[4 * (128 * y + x)]! };
    };
    const plain = await sample();
    world.set(actor, Primitive3D, { edgeShadow: true });
    world.set(weapon, Primitive3D, { edgeShadow: true });
    const marked = await sample();
    shots["spatial-edge"] = marked.png;
    const delta = (x: number, y: number) => plain.red(x, y) - marked.red(x, y);
    const band = [31, 30, 29].map((x) => delta(x, 35));
    check(
      "the shadow fades outside the silhouette within two pixels",
      band[0]! > 24 && band[1]! > 2 && band[1]! < band[0]! && band[2] === 0,
      band,
    );
    const interior = [delta(63, 32), delta(64, 32), delta(32, 40), delta(95, 32), delta(112, 32)];
    check(
      "equipment, actor interiors and unmarked instances retain their color",
      interior.every((v) => v === 0) && delta(80, 32) > 24,
      { interior, muzzle: delta(80, 32) },
    );
    const wall = [31, 32, 39].map((x) => delta(x, 24));
    check(
      "a nearer wall stays free of silhouette shadows",
      wall.every((v) => v === 0),
      wall,
    );
    // A nearby tree can simultaneously occlude the player and use camera cutaway.
    world.add(cover, Cutaway3D, { mode: "clip", feather: 0 });
    if (s.render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    s.render.spatial.setCutaway(
      { world: "game", entity: camera, seat: 0 },
      { at: { x: -1, y: 0.25, z: 0 }, radiusPixels: 4, groups: 1, fadeSeconds: 0 },
    );
    const through = await sample();
    const reveal = [30, 31, 32].map((x) => through.red(x, 24));
    check(
      "a cutaway exposes the same silhouette as the main color pass",
      reveal[0]! > reveal[1]! && reveal[1]! > reveal[2]! && reveal[2] === marked.red(36, 35),
      reveal,
    );
    world.remove(cover, Cutaway3D);
    world.add(camera, Environment3D, { aoStrength: 0.3, aoRadius: 0.6, toneMapping: "linear" });
    await sample();
    world.set(actor, Transform3D, { x: -5 });
    world.set(weapon, Transform3D, { x: -4.375 });
    counter.take();
    s.frame();
    const outside = counter.take();
    world.set(actor, Transform3D, { x: -0.5 });
    world.set(weapon, Transform3D, { x: 0.125 });
    s.frame();
    const inside = counter.take();
    check(
      "turning away and back reuses the surface and warmed programs",
      !outside.textures && !inside.textures && !outside.pipelines && !inside.pipelines,
      { outside, inside },
    );
    world.set(weapon, Primitive3D, { visible: false });
    world.set(actor, Surface3D, { texture: frame, alphaMode: "mask" });
    const cut = await sample();
    const hole = [40, 48].map((x) => cut.red(x, 32));
    check("the visible edge follows alpha-tested holes", hole[0]! < 231 && hole[1]! > 250, hole);
    await s.loseGpu();
    const restored = await sample();
    check(
      "recovery preserves cutout coverage and strength",
      restored.red(40, 32) === hole[0],
      restored.red(40, 32),
    );
    world.set(cover, Transform3D, { x: -0.5, y: 0, scaleX: 1.5, scaleY: 1.5 });
    const hidden = await sample();
    world.set(actor, Primitive3D, { edgeShadow: false });
    const clear = await sample();
    check("occluded actors leave no contour", hidden.png === clear.png, [
      hidden.red(31, 32),
      clear.red(31, 32),
    ]);
  } finally {
    s.dispose();
    counter.stop();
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
    world.add(camera, Environment3D, { toneMapping: "linear" });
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
      shadowCascades: 1,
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
      high.targetBytes - released.targetBytes === 4096 * 4096 * 4 &&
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
  }
  // Let the real scheduler queue collection on the next tick, including after device recovery.
  const { gcFrequency } = GCSystem.defaultOptions;
  try {
    GCSystem.defaultOptions.gcFrequency = 0;
    await renderReflections();
  } finally {
    GCSystem.defaultOptions.gcFrequency = gcFrequency;
  }
}

async function renderReflections(phase?: Interruption) {
  const s = await makeApp(128, 64, {
    graphics3D: "presentation",
    presentationEntities: 8,
    published: {
      files: { sky: "sky.png", idle: "idle.png" },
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
  const { assets } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const idleHandle = assets.texture("idle");
    const portrait = targetTexture(assets, "portrait");
    const cameras = [];
    for (const [index, image] of ["red", "green"].entries()) {
      const camera = world.spawn();
      cameras.push(camera);
      addTransform3D(world, camera, { z: 3 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportX: index / 2,
        viewportWidth: 0.5,
      });
      world.add(camera, Environment3D, { image: assets.texture(image), toneMapping: "linear" });
      world.add(camera, Sky3D, { image: assets.texture("green"), intensity: index ? 1 : 0.5 });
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
    else {
      await Effect.runPromise(s.render.prepare());
      s.frame();
    }
    const { at, png } = await s.pixels();
    const red = [at(16, 24), at(48, 24)];
    const green = [at(80, 24), at(112, 24)];
    const ground = [at(48, 40), at(112, 40)];
    const recovery = phase ? ` after interrupted ${phase}` : "";
    const sky = [at(4, 4), at(68, 4)];
    check(
      "two views use one sky with independent intensity and separate reflections" + recovery,
      close(sky, [
        [0, 95, 106],
        [0, 131, 146],
      ]),
      sky,
    );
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
    if (!phase) {
      await s.loseGpu();
      s.frame();
      const restored = await s.pixels();
      const colors = [
        restored.at(4, 4),
        restored.at(68, 4),
        restored.at(48, 24),
        restored.at(112, 24),
      ];
      check(
        "device recovery after warmup rebuilds both the visible sky and the IBL cubes",
        close(colors, [...sky, red[1]!, green[1]!]),
        colors,
      );
    }
    world.set(cameras[0]!, Sky3D, { image: assets.texture("red"), intensity: 1 });
    world.remove(cameras[1]!, Sky3D);
    s.frame();
    const next = await s.pixels();
    const switched = [next.at(4, 4), next.at(68, 4), next.at(48, 24), next.at(112, 24)];
    check(
      "switching and clearing backgrounds preserves each camera's PBR lighting" + recovery,
      close(switched, [[146, 0, 146], [0, 0, 0], red[1]!, green[1]!]),
      switched,
    );
    world.add(cameras[0]!, Fog3D, { mode: "distance", density: 5, color: 0x00ffff });
    s.frame();
    const fog = await s.pixels();
    const fogged = [fog.at(4, 4), fog.at(48, 24), fog.at(112, 24)];
    check(
      "distance fog covers the foreground and leaves the sky and adjacent view clear" + recovery,
      close(fogged, [switched[0]!, [0, 255, 255], green[1]!]),
      fogged,
    );
    if (phase) return;

    const measure = () => {
      s.render.requestFrameDiagnostic();
      s.app.frame(0);
      const frame = s.render.consumeFrameDiagnostic()!;
      const { draws, passes } = frame.stats;
      return { draws, passes, views: frame.passes.filter((pass) => pass.id === "world3D").length };
    };
    const { gc, texture } = s.pixi.renderer()!;
    const page = s.pixi.textureOf(assets.texture("red"))!.source;
    const idle = s.pixi.textureOf(idleHandle)!.source;
    const unloaded: string[] = [];
    page.on("unload", () => unloaded.push("sky"));
    idle.on("unload", () => unloaded.push("idle"));
    const pause = async () => {
      unloaded.length = 0;
      texture.initSource(idle);
      gc.now = performance.now() - gc.maxUnusedTime;
      gc.addResource(page, "resource");
      gc.addResource(idle, "resource");
      await new Promise<Ticker>((resolve) => Ticker.system.addOnce(resolve));
    };
    const resumeFrame = async (layout: string) => {
      const warm = measure();
      await pause();
      const resumed = measure();
      check(
        layout + " keeps the displayed environment and releases the idle image in the same frame",
        unloaded.join() === "idle" &&
          warm.views === 2 &&
          resumed.views === 2 &&
          resumed.draws === warm.draws &&
          resumed.passes === warm.passes,
        { unloaded, warm, resumed },
      );
    };
    await resumeFrame("a split view after a pause");
    await pause();
    const split = await s.pixels();
    check(
      "a split screenshot collects only the idle image after both views draw",
      split.png === fog.png && unloaded.join() === "idle",
      unloaded,
    );

    // A full-screen camera can replay a screenshot before Pixi renders anything else.
    world.set(cameras[0]!, Camera3D, { viewportWidth: 1 });
    world.set(cameras[1]!, Camera3D, { active: false });
    s.frame();
    const reference = await s.pixels();
    const warm = measure();
    await pause();
    const capture = await s.pixels();
    gc.run();
    const resumed = measure();
    check(
      "a screenshot after a pause keeps the restored sky and lighting warm for the next frame",
      capture.png === reference.png &&
        unloaded.join() === "idle" &&
        resumed.draws === warm.draws &&
        resumed.passes === warm.passes,
      { unloaded, warm, resumed },
    );

    world.set(cameras[1]!, Camera3D, { active: true, viewportX: 0, viewportWidth: 1, order: -1 });
    world.remove(cameras[1]!, Environment3D);
    world.add(cameras[1]!, RenderTarget2D, {
      texture: portrait,
      width: 64,
      height: 64,
    });
    s.frame();
    await resumeFrame("a named target before the main view");
  } finally {
    s.dispose();
  }
}

async function atmosphere() {
  const s = await makeApp(128, 64, {
    graphics3D: "presentation",
    presentationEntities: 16,
    platform: propPlatform(),
  });
  const world = s.app.presentation;
  const counter = new GpuWorkCounter();
  try {
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    // The centers of rows 24, 32 and 40 lie at heights +1, 0 and -1.
    addTransform3D(world, eye, { y: 1 / 16, z: 6 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 8, far: 100 });
    world.add(eye, Fog3D, {
      mode: "combined",
      color: 0xff0000,
      density: Math.LN2 / 4,
      start: 2,
      falloff: Math.LN2,
    });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 16, scaleY: 8 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, { kind: "basic", color: 0x0000ff });
    const nearby = world.spawn();
    addTransform3D(world, nearby, { x: -5, z: 5, scaleX: 2, scaleY: 6 });
    world.add(nearby, Primitive3D, { kind: "plane" });
    world.add(nearby, Surface3D, { kind: "basic", color: 0x00ff00 });
    s.frame();
    const { at, png } = await s.pixels();
    const rows = [at(24, 32), at(64, 24), at(64, 32), at(64, 40)];
    shots["spatial-atmosphere-height"] = png;
    check(
      "combined fog starts behind the near wall and transmits 1/√2, 1/2 and 1/4 across the valley",
      close(rows, [
        [0, 255, 0],
        [147, 0, 219],
        [188, 0, 188],
        [225, 0, 137],
      ]),
      rows,
    );
    const sample = async () => {
      counter.take();
      s.frame();
      const work = counter.take();
      const rgb = (await s.pixels()).at(64, 32);
      return { rgb, work };
    };
    world.set(eye, Fog3D, { mode: "height", falloff: 0, start: 99, density: Math.LN2 / 6 });
    const flat = await sample();
    world.set(eye, Fog3D, { density: 0 });
    const clear = await sample();
    world.set(eye, Fog3D, { color: 0x00ff00, density: 20 });
    const dense = await sample();
    check(
      "height fog ignores distance start and changing density and color needs no new passes or pipelines",
      close(
        [flat.rgb, clear.rgb, dense.rgb],
        [
          [188, 0, 188],
          [0, 0, 255],
          [0, 255, 0],
        ],
      ) &&
        [flat, clear, dense].every(
          ({ work }) =>
            work.pipelines === 0 &&
            work.draws === clear.work.draws &&
            work.passes === clear.work.passes,
        ),
      { flat, clear, dense },
    );
    const local = s.app.get(LocalCamera).presentation;
    const range = {
      far: 100,
      horizonStart: 5,
      horizonEnd: 7,
      shadowFadeStart: 4,
      shadowDistance: 8,
      shadowStrength: 1,
    };
    local.setRange3D(eye, range);
    world.set(eye, Camera3D, { clearColor: 0x0000ff });
    world.set(eye, Fog3D, {
      mode: "distance",
      color: 0xff0000,
      start: 2,
      density: Math.LN2 / 4,
      falloff: 10,
    });
    world.set(wall, Transform3D, { z: -2 });
    world.set(nearby, Surface3D, { color: 0 });
    const from = { x: -7, y: 0, z: 0 };
    const to = { x: 7, y: 0, z: 0 };
    const detach = bindParticles3D(
      s.app,
      { emitter: "beam", count: 1, worldPosition: () => from, value: () => 0 },
      [{ kind: "beam", from, to, width: 1, blend: "add", color: 0x00ff00 }],
    );
    s.frame();
    const beam = await s.pixels();
    const line = [beam.at(24, 32), beam.at(64, 32), beam.at(64, 40)];
    shots["spatial-atmosphere-beam"] = beam.png;
    check(
      "occlusion hides the beam and fog and horizon each halve its emission without adding fog light",
      close(line, [
        [0, 0, 0],
        [0, 137, 255],
        [0, 0, 255],
      ]),
      line,
    );
    detach();
    world.set(wall, Transform3D, { z: 0 });
    world.set(wall, Surface3D, { alphaMode: "blend", opacity: 0.5, color: 0x00ff00 });
    const straight = await sample();
    // Identical geometry and alpha encoding, with only the destination factor changed.
    world.set(wall, Transform3D, { x: -4, scaleX: 8 });
    const adjacent = world.spawn();
    addTransform3D(world, adjacent, { x: 4, scaleX: 8, scaleY: 8 });
    world.add(adjacent, Primitive3D, { kind: "plane" });
    world.add(adjacent, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      opacity: 0.5,
      color: 0x00ff00,
      blend: BlendMode.Add,
    });
    s.frame();
    const pair = await s.pixels();
    const mixed = [pair.at(48, 32), pair.at(96, 32)];
    check(
      "normal and additive surfaces sharing geometry keep distinct atmospheric attenuation",
      close(mixed, [
        [99, 99, 225],
        [0, 99, 255],
      ]),
      mixed,
    );
    world.destroyImmediate(adjacent);
    world.set(wall, Transform3D, { x: 0, scaleX: 16 });
    world.set(wall, Surface3D, { sourceAlpha: "premultiplied", color: 0x00bc00 });
    const associated = await sample();
    if (s.render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    world.set(wall, Surface3D, { shader: surfaceHandle(TEST_SHADOW_RECEIVER), emissive: 0x00ff00 });
    s.render.spatial
      .bindUniforms({ world: "presentation", entity: wall }, TEST_SHADOW_RECEIVER)
      .commit({ uniforms: {} });
    const managed = await sample();
    check(
      "straight, associated and managed PBR surfaces apply half coverage once to fog and horizon light",
      close(
        [straight.rgb, associated.rgb, managed.rgb],
        [
          [99, 99, 225],
          [99, 99, 225],
          [99, 99, 225],
        ],
      ),
      { straight, associated, managed },
    );
    world.set(wall, Surface3D, {
      shader: 0,
      emissive: 0,
      alphaMode: "opaque",
      opacity: 1,
      color: 0x0000ff,
    });
    world.set(wall, Transform3D, { z: -2 });
    world.remove(eye, Fog3D);
    const halves = s.assets.texture("halves");
    const white = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded([halves, white]));
    world.add(eye, Sky3D, { image: halves, intensity: 0.5 });
    const red = await sample();
    world.set(eye, Sky3D, { yaw: Math.PI });
    const green = await sample();
    world.set(eye, Sky3D, { intensity: 0 });
    const dark = await sample();
    world.set(eye, Sky3D, { image: white, intensity: 1 });
    const changed = await sample();
    check(
      "the horizon follows panorama rotation, black skies and image replacement on the same pipeline",
      close(
        [red.rgb, green.rgb, dark.rgb, changed.rgb],
        [
          [188, 0, 0],
          [0, 188, 0],
          [0, 0, 0],
          [255, 255, 255],
        ],
      ) &&
        green.work.pipelines === 0 &&
        dark.work.pipelines === 0 &&
        changed.work.pipelines === 0,
      { red, green, dark, changed },
    );
    const right = world.spawn();
    addTransform3D(world, right, { z: 6 });
    world.add(right, Camera3D, {
      projection: "orthographic",
      height: 8,
      viewportX: 0.5,
      viewportWidth: 0.5,
      order: 1,
    });
    world.add(right, Sky3D, { image: halves, yaw: Math.PI });
    local.setRange3D(right, range);
    world.set(eye, Camera3D, { viewportWidth: 0.5 });
    s.frame();
    const first = await s.pixels();
    world.set(right, Camera3D, { order: -1 });
    counter.take();
    s.frame();
    const work = counter.take();
    const swapped = await s.pixels();
    const seats = [first.at(32, 32), first.at(96, 32), swapped.at(32, 32), swapped.at(96, 32)];
    check(
      "sharing a stationary wall across two skies in either view order needs no new pipelines",
      close(seats, [
        [255, 255, 255],
        [0, 255, 0],
        [255, 255, 255],
        [0, 255, 0],
      ]) && !work.pipelines,
      { seats, work },
    );
    world.destroyImmediate(right);
    world.set(eye, Camera3D, { viewportWidth: 1 });
    await s.loseGpu();
    const restored = await sample();
    world.remove(eye, Sky3D);
    world.set(eye, Camera3D, { clearColor: 0xff0000 });
    const removed = await sample();
    local.setRange3D(eye, null);
    const disabled = await sample();
    check(
      "device recovery restores the sky and disabling the horizon reveals the unfogged wall",
      close(
        [restored.rgb, removed.rgb, disabled.rgb],
        [
          [255, 255, 255],
          [255, 0, 0],
          [0, 0, 255],
        ],
      ),
      { restored, removed, disabled },
    );
    // Both rays cover the same height interval [-2, 2] after the first four meters.
    // The integrated relative density is (4 - 1/4) / ln(2).
    world.add(eye, Fog3D, {
      mode: "combined",
      start: 4,
      color: 0xff0000,
      density: Math.LN2 ** 2 / 3.75,
      falloff: Math.LN2,
    });
    const heights = [];
    for (const sign of [-1, 1]) {
      const facing = { qx: -sign * Math.SQRT1_2, qw: Math.SQRT1_2, z: 0 };
      world.set(eye, Transform3D, { ...facing, y: sign * 6 });
      world.set(wall, Transform3D, { ...facing, y: -sign * 2 });
      heights.push((await sample()).rgb);
    }
    check(
      "opposite slopes integrate the same density along the active segment",
      close(heights, [
        [188, 0, 188],
        [188, 0, 188],
      ]),
      heights,
    );
    const level = { qx: 0, qw: 1 };
    world.set(eye, Camera3D, {
      projection: "perspective",
      fovY: Math.PI / 2,
      clearColor: 0x00ff00,
    });
    world.set(eye, Transform3D, { ...level, z: 6, y: 0 });
    world.set(wall, Transform3D, { ...level, y: 0, scaleX: 32, scaleY: 16 });
    local.setRange3D(eye, { ...range, horizonStart: 7, horizonEnd: 9 });
    const sideRay = Math.hypot(6, (6 * 32.5) / 32);
    // Keep all nine pixels of the center sample inside the clear segment.
    const start = 6.25;
    world.set(eye, Fog3D, { mode: "distance", start, density: Math.LN2 / (sideRay - start) });
    s.frame();
    const wide = await s.pixels();
    const edges = [wide.at(64, 32), wide.at(96, 32)];
    check(
      "perspective fog uses ray length while the horizon uses forward depth",
      close(edges, [
        [0, 0, 255],
        [188, 0, 188],
      ]),
      edges,
    );

    // After a display frame, prepare uses a temporary scene sharing the glTF material.
    world.destroyImmediate(wall);
    world.destroyImmediate(nearby);
    local.setRange3D(eye, null);
    world.set(eye, Camera3D, { projection: "orthographic", height: 2 });
    world.set(eye, Fog3D, { start: 0, color: 0xff0000, density: Math.LN2 / 6 });
    world.add(eye, Sky3D, { image: halves });
    const model = world.spawn();
    addTransform3D(world, model);
    world.add(model, Model3D, { source: s.assets.asset("model3d", "prop.glb") });
    await Effect.runPromise(s.assets.whenLoaded());
    const initial = await sample();
    await Effect.runPromise(s.render.prepare());
    const reloaded = await sample();
    await Effect.runPromise(s.render.prepare());
    // The displayed material is now a view-local variant of the warmed source.
    world.set(eye, Fog3D, { color: 0x0000ff });
    world.add(model, Cutaway3D, { mode: "clip", feather: 0 });
    s.render.spatial.setCutaway(
      { world: "presentation", entity: eye, seat: 0 },
      {
        at: { x: -0.25, y: 0, z: -1 },
        radiusPixels: 4,
        groups: 1,
        fadeSeconds: 0,
      },
    );
    const blue = await sample();
    const opening = (await s.pixels()).at(56, 32);
    world.remove(eye, Fog3D);
    const unfogged = await sample();
    check(
      "a glTF and its cutaway variant follow the active view through repeated preparation and fog removal",
      !reloaded.work.pipelines &&
        !unfogged.work.pipelines &&
        close(
          [initial.rgb, reloaded.rgb, blue.rgb, opening, unfogged.rgb],
          [
            [188, 188, 0],
            [188, 188, 0],
            [0, 188, 188],
            [255, 0, 0],
            [0, 255, 0],
          ],
        ),
      { initial, reloaded, blue, opening, unfogged },
    );
  } finally {
    counter.stop();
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
    s.render.requestFrameDiagnostic();
    s.frame();
    const firstBatch = s.render.consumeFrameDiagnostic()?.spatial?.views[0]?.batches?.[0];
    counter.take();
    s.render.requestFrameDiagnostic();
    s.frame();
    const grouped = counter.take();
    const diagnostic = s.render.consumeFrameDiagnostic();
    const batch = diagnostic?.spatial;
    // 128 matrices, one box with 24 positions/normals/UVs and 36 16-bit indices.
    check(
      "the frame reports submitted instances and one shared geometry",
      firstBatch?.uploadedBytes === 128 * 64 &&
        batch?.views[0]?.batches?.[0]?.uploadedBytes === 0 &&
        batch.instances === 128 &&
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
    addTransform3D(world, entities[2]!, { x: 20 });
    s.render.requestFrameDiagnostic();
    s.frame();
    const editedBatch = s.render.consumeFrameDiagnostic()?.spatial?.views[0]?.batches?.[0];
    check("moving one prop uploads one matrix", editedBatch?.uploadedBytes === 64, editedBatch);
    world.set(entities[0]!, Surface3D, { color: 0xff4000 });
    world.destroyImmediate(entities[1]!);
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
    const blended = counter.take();
    const after = await s.pixels();
    check(
      "adjacent blended props share one run without changing coverage",
      blended.draws < 10 &&
        close(
          entities
            .slice(3)
            .map((_, i) => after.at(4 + 8 * ((i + 3) % 16), 4 + 8 * Math.floor((i + 3) / 16))),
          colors.slice(3),
        ),
      { grouped, blended },
    );
    // The tinted batch owns its coverage buffer and borrows the box used by the blended run.
    world.destroyImmediate(entities[0]!);
    world.destroyImmediate(entities[2]!);
    counter.take();
    s.frame();
    const retired = counter.take();
    const remaining = (await s.pixels()).at(28, 4);
    check(
      "retiring the tinted batch keeps the shared box on the GPU",
      retired.buffers === 0 && close([remaining], [colors[3]!]),
      { retired, remaining },
    );
  } finally {
    counter.stop();
    s.dispose();
  }
}

function propPlatform() {
  const vertices = new Float32Array([
    -0.8, -0.8, 0, 0.8, -0.8, 0, 0, 0.8, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, 0, 0, 1, 0, 0.5, 1,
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
        { primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 2 }, material: 0 }] },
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
        { componentType: 5126, type: "VEC2", count: 3, bufferView: 0, byteOffset: 72 },
      ],
      bufferViews: [{ buffer: 0, byteLength: vertices.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: vertices.byteLength }],
    },
  };
  return {
    fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
    fetchBytes: () => Effect.succeed(new Uint8Array(vertices.buffer)),
  };
}

async function modelSlots() {
  const s = await makeApp(128, 64, {
    graphics3D: true,
    platform: propPlatform(),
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
    world.flush();
    const { spatial } = s.render;
    if (spatial.kind !== "rendered") throw new Error("expected the spatial renderer");
    const surface = () => spatial.modelSurface(world, right!, { slot: "Shell", alpha: 1 });
    const spark = surface().detach(0, 0.25, 0.25);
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
    const morphed = surface().detach(0, 0.25, 0.25);
    check(
      "the public surface sampler launches from a rigid batch and a morphed replacement",
      spark.position.x === 1 && spark.normal.z === 1 && morphed.position.x === 1.75,
      { spark, morphed },
    );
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

async function spatialEffectsScene() {
  const petal = {
    model: "prop.glb",
    slot: "Shell",
    texture: "ramp.png",
    alphaMode: "mask",
  } as const;
  const doc: VfxDoc = {
    formatVersion: 2,
    space: "spatial",
    layers: [
      {
        id: "petal",
        start: 0,
        duration: 2,
        source: petal,
        keys: {
          y: { 0: 1.15 },
          tint: { 0: "#ffff00" },
          cutoff: { 0: 0.25, 1: 0.75 },
          yaw: { 0: 0, 1: 0.4 },
        },
      },
      {
        id: "red",
        start: 0,
        duration: 2,
        source: { plane: "white" },
        keys: {
          x: { 0: 1 },
          z: { 0: 0.5 },
          scaleX: { 0: 1.6 },
          tint: { 0: "#ff0000" },
          opacity: { 0: 0.5, 1: 0 },
        },
      },
      {
        id: "blue",
        start: 0,
        duration: 2,
        source: { plane: "white" },
        keys: {
          x: { 0: 1 },
          z: { 0: -0.5 },
          scaleX: { 0: 1.6 },
          tint: { 0: "#0000ff" },
          opacity: { 0: 0.5 },
        },
      },
      {
        id: "green",
        start: 0,
        duration: 2,
        source: { billboard: "white" },
        keys: { x: { 0: 1 }, scaleX: { 0: 1.6 }, tint: { 0: "#00ff00" }, opacity: { 0: 0.5 } },
      },
      {
        id: "marker",
        start: 0,
        duration: 2,
        source: { billboard: "halves" },
        keys: { x: { 0: 1 }, y: { 0: -1.2 }, scaleX: { 0: 1.5 }, scaleY: { 0: 0.75 } },
      },
      ...[0.7, 0.4].map((radius, index) => ({
        id: "ring" + index,
        start: 1.2 + 0.04 * index,
        duration: 0.5,
        source: petal,
        placement: {
          kind: "ring",
          count: index ? 4 : 6,
          radii: [radius, radius],
          radial: true,
          stagger: 0.03,
        } as const,
        keys: {
          y: { 0: -0.85 },
          scale: { 0: 0.12, 0.5: 0.4 },
          roll: { 0: 0, 0.5: 1 },
          cutoff: { 0: 0.55, 0.5: 0.1 },
          tint: { 0: "#ffff00" },
        },
      })),
      {
        id: "floor",
        start: 1.2,
        duration: 0.6,
        source: { plane: "white" },
        keys: {
          y: { 0: -1.25 },
          pitch: { 0: -Math.PI / 2 },
          scale: { 0: 1, 0.6: 2.4 },
          tint: { 0: "#00ffff" },
          opacity: { 0: 0.5 },
        },
      },
    ],
  };
  const s = await makeApp(192, 96, {
    graphics3D: true,
    presentationEntities: 16,
    plugins: [
      visualEffectsPlugin({
        spatial: spatialEffects,
        platform: { fetchText: () => Effect.succeed(JSON.stringify(doc)) },
      }),
    ],
    platform: propPlatform(),
    images(path) {
      if (path !== "ramp.png") return imageAt(path);
      const image = imageAt("white")!;
      for (let i = 3; i < image.data.length; i += 4) {
        image.data[i] = (Math.floor(i / 4) % image.width) * 17;
      }
      return image;
    },
  });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = (back: boolean, target = false) => {
      const entity = world.spawn();
      addTransform3D(world, entity, back ? { z: -4, qy: 1, qw: 0 } : { z: 4 });
      world.add(entity, Camera3D, {
        projection: "orthographic",
        height: 4,
        viewportX: back ? 0.5 : 0,
        viewportWidth: target ? 1 : 0.5,
        order: back ? 1 : 0,
      });
      return entity;
    };
    const front = camera(false);
    const rear = camera(true);
    const prop = world.spawn();
    addTransform3D(world, prop, { x: -0.5, z: 1, scaleX: 0.35, scaleY: 0.35, scaleZ: 0.35 });
    world.add(prop, Primitive3D, { kind: "box" });
    world.add(prop, Surface3D, { kind: "basic" });
    render.requestFrameDiagnostic();
    s.frame();
    const baseline = render.consumeFrameDiagnostic()!.spatial!;
    const portrait = camera(false, true);
    world.add(portrait, RenderTarget2D, {
      texture: targetTexture(assets, "frozen"),
      width: 96,
      height: 96,
      everyFrames: 0,
    });
    const handle = assets.asset("vfx", "studio.vfx.json");
    await Effect.runPromise(assets.whenLoaded([handle]));
    const fx = s.app.get(VisualEffects);
    const left = fx.preview(handle, { x: -1, seed: 5 });
    const right = fx.preview(handle, { x: 1, seed: 5 });
    const muted = new Set(["blue", "green", "marker"]);
    left.sample(0);
    right.sample(0, muted);
    render.requestFrameDiagnostic();
    s.frame();
    const initial = render.consumeFrameDiagnostic()!.spatial!;
    // One masked batch, one adjacent blended pair and three individual surfaces.
    check(
      "each live view adds five draws and twelve triangles",
      baseline.views.every((prior) => {
        const view = initial.views.find((item) => item.camera === prior.camera)!;
        return view.draws === prior.draws + 5 && view.triangles === prior.triangles! + 12;
      }),
      { baseline, initial },
    );
    const first = await s.pixels();
    shots["spatial-vfx-opposite"] = first.png;
    const samples = [
      first.at(48, 48),
      first.at(144, 48),
      first.at(36, 48),
      first.at(156, 48),
      first.at(39, 77),
      first.at(135, 77),
      first.at(24, 21),
      first.at(72, 21),
    ];
    check(
      "opposite views reverse translucent depth, preserve billboard orientation and occlude only the far side",
      close(samples, [
        [188, 137, 99],
        [99, 137, 188],
        [255, 255, 255],
        [137, 165, 207],
        [255, 0, 0],
        [255, 0, 0],
        [255, 255, 0],
        [255, 255, 0],
      ]) && !!initial?.instances,
      { samples, initial },
    );
    const reference = first.all();
    for (const [hidden, visibleX] of [
      [left, 72],
      [right, 24],
    ] as const) {
      hidden.sample(0, new Set(["petal"]));
      render.requestFrameDiagnostic();
      s.frame();
      const single = render.consumeFrameDiagnostic()?.spatial;
      const image = (await s.pixels()).all();
      const agrees = [visibleX, 192 - visibleX].every((center) => {
        for (let y = 1; y < 39; y++) {
          const start = (y * 192 + center - 19) * 4;
          if (
            !image
              .subarray(start, start + 38 * 4)
              .every((value, i) => value === reference[start + i])
          )
            return false;
        }
        return true;
      });
      check(
        "masked batch agrees with individually drawn petal at x=" + visibleX,
        !!single &&
          single.views.every((view) =>
            view.batches?.every((batch) => batch.key !== initial.views[0]!.batches![0]!.key),
          ) &&
          agrees,
        single,
      );
      hidden.sample(0, hidden === right ? muted : undefined);
    }
    for (const [other, offset] of [
      [rear, 0],
      [front, 96],
    ] as const) {
      world.set(other, Camera3D, { active: false });
      s.frame();
      const single = (await s.pixels()).all();
      check(
        "spatial effect agrees with isolated view at x=" + offset,
        single.every(
          (v, i) =>
            Math.floor(i / 4) % 192 < offset ||
            Math.floor(i / 4) % 192 >= offset + 96 ||
            reference[i] === v,
        ),
        offset,
      );
      world.set(other, Camera3D, { active: true });
    }
    world.set(front, Camera3D, { order: 2 });
    s.frame();
    const reverse = (await s.pixels()).all();
    check(
      "exchanging the two cameras preserves the complete image",
      reverse.every((v, i) => reference[i] === v),
      reverse.length,
    );
    left.sample(1);
    s.frame();
    const changed = await s.pixels();
    const pixels = [changed.at(24, 21), changed.at(72, 21), changed.at(48, 48), changed.at(88, 48)];
    check(
      "independent mask and opacity leave the other petal and blue plane visible",
      close(pixels, [
        [0, 0, 0],
        [255, 255, 0],
        [0, 188, 137],
        [188, 0, 0],
      ]),
      pixels,
    );
    const { spatial } = render;
    const held = render.targetViews[0]!.view;
    const live = render.views.find((view) => view.camera === front);
    if (held.kind !== "3d" || live?.kind !== "3d" || spatial.kind !== "rendered")
      throw new Error("missing effect views");
    const old = await spatial.pick(held, 24, 21);
    const current = await spatial.pick(live, 24, 21);
    check(
      "held coverage and the new mask select independently",
      old.kind === "hit" && old.world === s.app.presentation && current.kind === "miss",
      [old.kind, current.kind],
    );
    left.cancel();
    const replacement = fx.preview(handle, { x: -1, seed: 5 });
    replacement.sample(0);
    s.frame();
    const stale = await spatial.pick(held, 24, 21);
    check(
      "a reused presentation slot cannot inherit a frozen pick",
      stale.kind === "stale",
      stale.kind,
    );
    replacement.cancel();
    // Tilt both cameras down 30 degrees to see the horizontal plane and both rings.
    const sin = Math.sin(Math.PI / 12),
      cos = Math.cos(Math.PI / 12);
    world.set(front, Transform3D, { y: 2, z: Math.sqrt(12), qx: -sin, qw: cos });
    world.set(rear, Transform3D, { y: 2, z: -Math.sqrt(12), qy: cos, qz: sin });
    right.sample(1.285);
    const opening = right.costs.filter((layer) => layer.id.startsWith("ring"));
    right.sample(1.43);
    const open = right.costs.filter((layer) => layer.id.startsWith("ring"));
    check(
      "staggered rings admit three and two petals, then all ten",
      opening[0]?.admitted === 3 &&
        opening[1]?.admitted === 2 &&
        open[0]?.admitted === 6 &&
        open[1]?.admitted === 4,
      { opening, open },
    );
    s.frame();
    s.frame();
    const bloom = await s.pixels();
    shots["spatial-vfx-bloom"] = bloom.png;
    const ground = [bloom.at(72, 74), bloom.at(120, 74)];
    check(
      "both tilted views see the expanding floor",
      close(ground, [
        [0, 188, 188],
        [0, 188, 188],
      ]),
      ground,
    );
    const beforeLoss = bloom.all();
    world.set(front, Camera3D, { order: 0 });
    s.frame();
    const swapped = (await s.pixels()).all();
    check(
      "camera order preserves the unfolding rings",
      swapped.every((v, i) => v === beforeLoss[i]),
      swapped.length,
    );
    await s.loseGpu();
    s.frame();
    const restored = (await s.pixels()).all();
    check(
      "device recovery restores only surviving effect samples and their textures",
      restored.every((v, i) => v === beforeLoss[i]),
      restored.length,
    );
    right.cancel();
    world.destroyImmediate(portrait);
    render.requestFrameDiagnostic();
    s.frame();
    const empty = render.consumeFrameDiagnostic()?.spatial;
    check(
      "last release retires all effect draws and texture bindings",
      s.app.presentation.aliveCount === 0 &&
        empty?.textureBytes === baseline.textureBytes &&
        empty.views.length === baseline.views.length &&
        empty.views.every(
          (view) =>
            view.draws === baseline.views.find((other) => other.camera === view.camera)?.draws,
        ),
      { empty, baseline },
    );
  } finally {
    s.dispose();
  }
}

async function hdrPost() {
  const s = await makeApp(192, 64, { graphics3D: true });
  const { world } = s;
  try {
    world.remove(s.camera, Camera2D);
    s.render.setQuality("high");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 5 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
    world.add(camera, Environment3D, { toneMapping: "linear", exposure: 1 });
    world.add(camera, Bloom, { threshold: 0.92, knee: 0.05, intensity: 0.5, spread: 0.6 });
    world.add(camera, ColorAdjust, {
      tonemap: Tonemap.AgX,
      exposure: 0,
      contrast: 1,
      saturation: 1,
    });

    const quad = (
      x: number,
      surface: {
        kind: "standard" | "basic";
        color: number;
        emissive?: number;
        emissiveIntensity?: number;
      },
    ) => {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, scaleX: 0.8, scaleY: 0.8 });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, surface);
      return entity;
    };

    // Left: HDR emissive (6.0 > 1.0), Center: SDR white (1.0), Right: mid-gray (0x808080).
    quad(-2, { kind: "standard", color: 0x000000, emissive: 0xffffff, emissiveIntensity: 6.0 });
    quad(0, { kind: "standard", color: 0x000000, emissive: 0xffffff, emissiveIntensity: 1.0 });
    quad(2, { kind: "basic", color: 0x808080 });

    s.frame();
    const p = await s.pixels();
    shots["spatial-scene-hdr"] = p.png;
    const hdrCenter = p.at(32, 32);
    const hdrHalo = p.at(50, 32);
    const sdrCenter = p.at(96, 32);
    const sdrHalo = p.at(114, 32);
    const midGray = p.at(160, 32);

    check(
      "HDR emissive > 1.0 survives world3D -> Bloom -> ColorAdjust(AgX) brighter than SDR 1.0 and blooms without clamping or double-gamma",
      hdrCenter[0]! > sdrCenter[0]! &&
        hdrHalo[0]! > sdrHalo[0]! &&
        hdrHalo[0]! > 20 &&
        midGray[0]! >= 100 &&
        midGray[0]! <= 155,
      { hdrCenter, hdrHalo, sdrCenter, sdrHalo, midGray },
    );

    // Low-tier fallback renders cleanly with RGBA8 LDR path.
    s.render.setQuality("low");
    s.frame();
    const low = await s.pixels();
    const lowHdr = low.at(32, 32);
    const lowMid = low.at(160, 32);
    check(
      "low-tier RGBA8 fallback preserves bright emissive and mid-gray without errors",
      lowHdr[0]! >= 180 && lowMid[0]! >= 90 && lowMid[0]! <= 165,
      { lowHdr, lowMid },
    );
  } finally {
    s.dispose();
  }
}

export const SPATIAL_SCENE_SUITES = {
  "spatial-vfx": spatialEffectsScene,
  "spatial-scene-roundtrip": roundTrip,
  "spatial-scene-surfaces": surfaces,
  "spatial-scene-local-lights": localLightChanges,
  "spatial-scene-materials": materialMaps,
  "spatial-edge": edgeShadow,
  "spatial-indoor": spatialIndoor,
  "spatial-scene-shadows": shadows,
  "spatial-shadows-local": localShadows,
  "spatial-shadows-cascades": cascadedShadows,
  "spatial-shadows-atlas": async () => (await import("./shadowAtlas")).shadowAtlas(),
  "spatial-scene-environment": reflections,
  "spatial-scene-atmosphere": atmosphere,
  "spatial-scene-instances": repeatedProps,
  "spatial-scene-model": modelSlots,
  "spatial-scene-hdr": hdrPost,
};
