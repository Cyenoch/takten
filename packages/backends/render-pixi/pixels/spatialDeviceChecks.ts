import { PhysicalResourceLedger, type SurfaceProgram } from "@takten/render";
import { Effect, Exit } from "effect";
import {
  BufferImageSource,
  Container,
  ExternalSource,
  ImageSource,
  Rectangle,
  RenderTexture,
  Sprite,
  Texture,
} from "pixi.js";
import {
  DataTexture,
  DirectionalLight,
  CanvasTexture,
  RepeatWrapping,
  SRGBColorSpace,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
  ShaderMaterial,
} from "three";
import { openWebGL2, type RendererOptions } from "../src/device";
import type { SpatialDevice } from "../src/three/device";
import { sectorMaskGLSL } from "../src/three/indirectGL";
import { gpuCaps } from "../src/gpuCaps";
import { shareModelTextures, textureStorage } from "../src/three/modelTextures";
import { measureScene } from "../src/three/measure";
import { loadWebGPU } from "../src/programs";
import { check, close, shots } from "./report";
import { BACKEND } from "./scene";
import { checkIdBytes } from "./spatialPickChecks";
import { checkDeblocking } from "./spatialDeblock";
import { checkSpatialFiltering } from "./spatialFiltering";
import { checkMobileShadowCache } from "./shadowAtlas";

const neutral = { clearColor: 0, clearAlpha: 0, exposure: 1, toneMapping: "linear" } as const;

declare const TEST_OPAQUE_COLOR: SurfaceProgram;
declare const TEST_LENS: SurfaceProgram;

// Exercise the actual SSIL mask functions at all 32 sector boundaries. The first
// suffix and last prefix cover the entire hemisphere, including the top bit.
async function sectorMaterial() {
  if (BACKEND === "webgl2")
    return new ShaderMaterial({
      vertexShader: "void main(){gl_Position=vec4(position.xy,0.0,1.0);}",
      fragmentShader: `precision highp float;
precision highp int;
${sectorMaskGLSL}
void main(){
  uint i=uint(gl_FragCoord.x)/2u;
  float lo=float(i)/32.0, hi=float(i+1u)/32.0;
  gl_FragColor=vec4(
    float(popcnt32(sectors(vec2(-1.0,hi)))==i+1u),
    float(popcnt32(sectors(vec2(lo,2.0)))==32u-i),
    float(sectors(vec2(lo,lo))==0u && sectors(vec2(lo,hi))==(1u<<i)),
    1.0);
}`,
    });
  const [{ NodeMaterial }, { screenCoordinate, wgslFn }, { sectorMaskWGSL }] = await Promise.all([
    import("three/webgpu"),
    import("three/tsl"),
    import("../src/three/indirectGPU"),
  ]);
  const material = new NodeMaterial();
  material.fragmentNode = wgslFn(`
fn sectorCounts(pixel:vec2f)->vec4f {
  let i=u32(pixel.x)/2u;
  let lo=f32(i)/32.0;
  let hi=f32(i+1u)/32.0;
  return vec4f(
    select(0.0,1.0,countOneBits(tkSectors(vec2f(-1,hi)))==i+1u),
    select(0.0,1.0,countOneBits(tkSectors(vec2f(lo,2)))==32u-i),
    select(0.0,1.0,tkSectors(vec2f(lo,lo))==0u && tkSectors(vec2f(lo,hi))==(1u<<i)),
    1.0);
}
${sectorMaskWGSL}`)({ pixel: screenCoordinate });
  return material;
}

function checkOpaqueSnapshot(
  device: SpatialDevice,
  read: (
    texture: Texture,
    background?: number,
    shot?: string,
  ) => (x: number, y: number) => number[],
) {
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const scene = new Scene();
  const sun = new DirectionalLight();
  sun.position.set(0, 0, 4);
  sun.shadow.mapSize.set(64, 64);
  sun.castShadow = true;
  // A receiver requests the shadow map. Pure emission keeps the reference colors fixed.
  const wall = new Mesh(
    new PlaneGeometry(2, 2),
    new MeshStandardMaterial({ color: 0, metalness: 1, emissive: 0x0000ff }),
  );
  wall.receiveShadow = true;
  const slots = [
    new MeshBasicMaterial({ color: 0xff0000, alphaTest: 0.5 }),
    new MeshBasicMaterial({ color: 0x00ff00, alphaHash: true }),
    new MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.5, depthWrite: false }),
  ];
  const panel = new Mesh(new PlaneGeometry(1, 2, 1, 3), slots);
  for (let i = 0; i < slots.length; i++) panel.geometry.addGroup(i * 6, 6, i);
  panel.position.set(0.5, 0, 0.5);
  panel.castShadow = true;
  const color = device.createProgram(TEST_OPAQUE_COLOR);
  const both = device.createProgram(TEST_LENS);
  color.update({ time: 0, uniforms: {} });
  both.update({ time: 0, uniforms: { shift: [0.5, 0] } });
  const lens = new Mesh(new PlaneGeometry(1, 2), color.material);
  lens.position.set(-0.5, 0, 1);
  const foreground = new Mesh(new PlaneGeometry(0.2, 0.2), new MeshBasicMaterial());
  foreground.position.set(-0.5, 0, 1.5);
  scene.add(sun, wall, panel, lens, foreground);
  const previous = device.renderer.shadowMap.enabled;
  device.renderer.shadowMap.enabled = true;
  try {
    for (const program of [color, both]) {
      const label = program.shader.spatial.depth ? "color-depth" : "color";
      let main = 0;
      let shadow = 0;
      panel.onAfterRender = (_renderer, _scene, eye) => {
        if (eye === camera) main++;
      };
      panel.onAfterShadow = () => {
        shadow++;
      };
      lens.material = program.material;
      device.beginFrame(1 / 60, "high");
      const texture = device.draw(scene, camera, scene, 64, 64, {
        ...neutral,
        programs: [program],
      });
      const at = read(texture, 0, "spatial-opaque-" + label);
      const colors = [at(16, 10), at(8, 32), at(16, 54), at(48, 54), at(16, 32)];
      check(
        label + " lens sees masked and hashed slots before glass and preserves foreground depth",
        close(colors, [
          [255, 0, 0, 255],
          [0, 255, 0, 255],
          [0, 0, 255, 255],
          [188, 0, 188, 255],
          [255, 255, 255, 255],
        ]),
        colors,
      );
      check(
        label + " snapshot draws and casts each mixed-material slot once, including glass",
        main === 3 && shadow === 3 && device.captures === 1,
        { main, shadow, captures: device.captures },
      );
    }
  } finally {
    device.renderer.shadowMap.enabled = previous;
    device.release(scene);
    for (const material of [
      ...slots,
      wall.material,
      color.material,
      both.material,
      foreground.material,
    ])
      material.dispose();
    for (const mesh of [panel, wall, lens, foreground]) mesh.geometry.dispose();
    sun.dispose();
    scene.dispose();
  }
}

async function openDevice() {
  const canvas = document.createElement("canvas");
  const getContext = canvas.getContext.bind(canvas);
  let requests = 0;
  Object.assign(canvas, {
    getContext(kind: string, attributes?: unknown) {
      requests++;
      return getContext(kind, attributes);
    },
  });
  const options: RendererOptions = {
    width: 64,
    height: 64,
    pixelRatio: 1,
    antialias: true,
    graphics3D: true,
    platform: {
      name: "web",
      getCanvas: () => canvas,
      createCanvas: (width, height) =>
        Object.assign(document.createElement("canvas"), { width, height }),
      createWebGL2: (attributes) => canvas.getContext("webgl2", attributes)!,
      clock: {
        now: () => performance.now(),
        requestFrame: (cb) => requestAnimationFrame(cb),
        cancelFrame: (id) => cancelAnimationFrame(id),
      },
      webGPU: {
        gpu: navigator.gpu,
        createContext() {
          check(
            "only Pixi presentation claims the canvas after the mixed probe",
            requests === 0,
            requests,
          );
          return canvas.getContext("webgpu")!;
        },
        replaceCanvas: () => document.createElement("canvas"),
      },
    },
  };
  if (BACKEND === "webgpu") {
    const { openWebGPU } = await loadWebGPU();
    const pending = new AbortController();
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error("missing WebGPU adapter for cancellation");
    const request = adapter.requestDevice.bind(adapter);
    let device: GPUDevice | undefined;
    adapter.requestDevice = async (descriptor) => {
      device = await request(descriptor);
      pending.abort();
      return device;
    };
    const gpu = { requestAdapter: async () => adapter } as GPU;
    const cancelled = await openWebGPU(
      {
        ...options,
        platform: { ...options.platform, webGPU: { ...options.platform.webGPU!, gpu } },
      },
      pending.signal,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    check(
      "a late device closes before Pixi initialization",
      cancelled === pending.signal.reason &&
        (await device?.lost)?.reason === "destroyed" &&
        requests === 0,
      String(cancelled),
    );
    const controller = new AbortController();
    const interrupted = await openWebGPU(
      {
        ...options,
        platform: {
          ...options.platform,
          createCanvas(w, h) {
            controller.abort();
            return options.platform.createCanvas(w, h);
          },
        },
      },
      controller.signal,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    check(
      "cancelling Three initialization leaves the presentation canvas free",
      interrupted === controller.signal.reason && requests === 0,
      [String(interrupted), requests],
    );
  } else {
    const controller = new AbortController();
    const interrupted = await Effect.runPromiseExit(
      openWebGL2({
        ...options,
        platform: {
          ...options.platform,
          createWebGL2(attributes) {
            const context = options.platform.createWebGL2(attributes);
            queueMicrotask(() => controller.abort());
            return context;
          },
        },
      }),
      { signal: controller.signal },
    );
    const context = getContext("webgl2");
    check(
      "cancellation during Pixi initialization returns a reusable WebGL2 context",
      Exit.hasInterrupts(interrupted) && !!context && !context.isContextLost(),
      interrupted._tag,
    );
  }
  return BACKEND === "webgpu"
    ? (await loadWebGPU()).openWebGPU(options)
    : Effect.runPromise(openWebGL2(options));
}

export async function spatialDeviceChecks() {
  const opened = await openDevice();
  const { renderer, spatial, device } = opened;
  const canvas = renderer.canvas;
  const geometry = new PlaneGeometry(2, 2);
  const scene = new Scene();
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 3;
  const plane = (color: number, z: number, scale: number, opacity = 1) => {
    const material = new MeshBasicMaterial({ color, transparent: opacity < 1, opacity });
    const mesh = new Mesh(geometry, material);
    mesh.position.z = z;
    mesh.scale.setScalar(scale);
    scene.add(mesh);
    return mesh;
  };
  const near = plane(0x00ff00, 1, 0.25);
  const far = plane(0x0000ff, 0, 1);
  const red = plane(0xff0000, 0.5, 0.5, 0.5);
  const layer = new Container();
  const picture = layer.addChild(new Sprite());
  const hud = layer.addChild(
    new Sprite({ texture: Texture.WHITE, tint: 0xffff00, width: 4, height: 4 }),
  );
  const target = RenderTexture.create({ width: 64, height: 64 });
  const read = (texture: Texture, background = 0, shot?: string) => {
    picture.texture = texture;
    renderer.render({
      container: layer,
      target,
      clear: true,
      clearColor: [background, background, background, 1],
    });
    const { pixels } = renderer.extract.pixels({ target });
    if (shot) {
      const image = document.createElement("canvas");
      image.width = image.height = 64;
      const frame = new ImageData(new Uint8ClampedArray(pixels), 64, 64);
      image.getContext("2d")!.putImageData(frame, 0, 0);
      shots[shot] = image.toDataURL();
    }
    return (x: number, y: number) =>
      Array.from(pixels.subarray((y * 64 + x) * 4, (y * 64 + x) * 4 + 4));
  };
  const key = {};
  const other = {};
  const input = RenderTexture.create({ width: 64, height: 64, dynamic: true });
  const pattern = new Container();
  const atlas = new Texture({
    source: new BufferImageSource({
      width: 2,
      height: 1,
      format: "rgba8unorm",
      resource: new Uint8Array([255, 0, 0, 255, 128, 128, 128, 255]),
    }),
    frame: new Rectangle(1, 0, 1, 1),
  });
  let disposed = false;
  const disposeThree = async () => {
    geometry.dispose();
    for (const mesh of [near, far, red]) mesh.material.dispose();
    await spatial?.dispose();
    disposed = true;
  };
  try {
    if (!spatial) throw new Error("missing spatial device");
    const ledger = new PhysicalResourceLedger(1);
    spatial.attachLedger?.(ledger);
    const gl = device ? null : canvas.getContext("webgl2")!;
    const gpu = "frameAutoUpdate" in spatial.renderer ? spatial.renderer : undefined;
    if (gl) {
      const startup = gl.getError();
      check(
        "one clean, shared WebGL2 context",
        startup === gl.NO_ERROR &&
          "getContext" in spatial.renderer &&
          spatial.renderer.getContext() === gl,
        startup,
      );
    }
    if (device)
      check("mixed WebGPU uses native submission", !!gpu && !opened.frameScope, opened.backend);
    device?.pushErrorScope("validation");
    const edge: number =
      device?.limits.maxTextureDimension2D ?? gl!.getParameter(gl!.MAX_TEXTURE_SIZE);
    const depth: number =
      device?.limits.maxTextureArrayLayers ?? gl!.getParameter(gl!.MAX_ARRAY_TEXTURE_LAYERS);
    for (const [width, height, layers] of [
      [edge + 1, 1, 1],
      [1, edge + 1, 1],
      [1, 1, depth + 1],
    ] as const) {
      const array = layers > 1;
      const label = array ? "stone.layers.png" : "weights.srgba.png";
      const texture = new Texture({
        source: new BufferImageSource({
          label,
          width,
          height,
          arrayLayerCount: layers,
          viewDimension: array ? "2d-array" : "2d",
          format: array ? "rgba8unorm" : "rgba8unorm-srgb",
          resource: new Uint8Array(width * height * layers * 4),
        }),
      });
      const created = ledger.snapshot().textures.created;
      let message = "";
      try {
        spatial.sample(texture, array ? "layers" : "color");
      } catch (error) {
        message = String(error);
      } finally {
        texture.destroy(true);
      }
      const size = `${width}x${height}x${layers}`;
      check(
        `oversized material ${size} reports the device limit before allocating`,
        message.includes(label) &&
          message.includes(size) &&
          message.includes(String(array ? depth : edge)) &&
          ledger.snapshot().textures.created === created,
        { message, edge, depth, created, after: ledger.snapshot().textures.created },
      );
    }
    const before = gpu?.info.frame ?? 0;
    spatial.beginFrame(1 / 60);
    await checkIdBytes(spatial);
    const draw = () => spatial.draw(scene, camera, key, 64, 64, neutral);
    const at = read(draw());
    const pixels = [at(32, 32), at(20, 20), at(8, 8), at(1, 1)];
    check(
      "near depth, linear blend, far color and Pixi HUD",
      close(pixels, [
        [0, 255, 0, 255],
        [188, 0, 188, 255],
        [0, 0, 255, 255],
        [255, 255, 0, 255],
      ]),
      pixels,
    );
    hud.visible = false;
    if (gl) {
      const cube = RenderTexture.create({
        width: 32,
        height: 32,
        viewDimension: "cube",
        arrayLayerCount: 6,
        mipLevelCount: 2,
      });
      const array = RenderTexture.create({
        width: 32,
        height: 32,
        viewDimension: "2d-array",
        arrayLayerCount: 2,
        mipLevelCount: 2,
      });
      const subresources = [
        { target: cube, layer: 0, mipLevel: 0 },
        { target: cube, layer: 2, mipLevel: 0 },
        { target: cube, layer: 2, mipLevel: 1 },
        { target: array, layer: 0, mipLevel: 0 },
        { target: array, layer: 1, mipLevel: 0 },
        { target: array, layer: 1, mipLevel: 1 },
      ];
      try {
        for (const [i, binding] of subresources.entries()) {
          renderer.renderTarget.bind({
            ...binding,
            clear: true,
            clearColor: [(i + 1) / 8, 0, 0, 1],
          });
          read(draw());
        }
        const colors = [];
        for (const binding of subresources) {
          renderer.renderTarget.bind({ ...binding, clear: false });
          const pixel = new Uint8Array(4);
          gl.readPixels(3, 3, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          colors.push(pixel[0]!);
        }
        check(
          "alternating equal-size faces, array layers and mips survive mixed views",
          colors.every((red, i) => Math.abs(red - (i + 1) * 32) <= 1),
          colors,
        );
      } finally {
        renderer.renderTarget.bind({ target, clear: false });
        cube.destroy(true);
        array.destroy(true);
      }
    }
    const interruptedKey = {};
    const prior = spatial.draw(scene, camera, interruptedKey, 64, 64, neutral);
    const failure = new Error("interrupted spatial refresh");
    const beforeDraw = far.onBeforeRender;
    let errorDuringDraw: unknown;
    try {
      far.onBeforeRender = () => {
        throw failure;
      };
      spatial.draw(scene, camera, interruptedKey, 64, 64, neutral);
    } catch (error) {
      errorDuringDraw = error;
    } finally {
      far.onBeforeRender = beforeDraw;
    }
    const failed = spatial.viewTargetInfo?.(interruptedKey);
    const recovered = read(spatial.draw(scene, camera, interruptedKey, 64, 64, neutral))(32, 32);
    check(
      "a failed refresh retires its output and the next complete draw recovers",
      errorDuringDraw === failure &&
        prior.destroyed &&
        !failed &&
        close([recovered], [[0, 255, 0, 255]]),
      recovered,
    );
    spatial.release(interruptedKey);
    const beforeStencil = ledger.snapshot().targets;
    const stencilKey = {};
    const stencilCount = { linear: 0, display: 0 };
    const stopTrace = ledger.trace(({ kind, owner }) => {
      if (kind !== "create") return;
      if (owner === "spatial.view.linear") stencilCount.linear++;
      if (owner === "spatial.view.display") stencilCount.display++;
    });
    try {
      for (const stencil of [false, true, false, true, false])
        spatial.draw(scene, camera, stencilKey, 64, 64, { ...neutral, samples: 1, stencil });
    } finally {
      spatial.release(stencilKey);
      stopTrace();
    }
    const afterStencil = ledger.snapshot().targets;
    check(
      "stencil transitions replace only the linear attachment and release every live target",
      stencilCount.linear === 5 &&
        stencilCount.display === 1 &&
        beforeStencil.live === afterStencil.live &&
        beforeStencil.estimatedBytes === afterStencil.estimatedBytes,
      { stencilCount, beforeStencil, afterStencil },
    );
    const first = draw();
    const second = spatial.draw(scene, camera, other, 64, 64, neutral);
    for (let i = 0; i < 10; i++) {
      near.material.color.set(i % 2 ? 0xff00ff : 0xffff00);
      read(draw());
    }
    const ordered = [read(first)(32, 32), read(second)(32, 32)];
    check(
      "successive updates keep each view's own picture",
      close(ordered, [
        [255, 0, 255, 255],
        [0, 255, 0, 255],
      ]),
      ordered,
    );
    if (gpu) {
      const calls = gpu.info.calls;
      await new Promise(requestAnimationFrame);
      check(
        "one Three frame per engine frame across views and idle refreshes",
        gpu.info.frame === before + 1 && gpu.info.calls === calls && !gpu.getAnimationLoop(),
        [before, gpu.info.frame],
      );
    }
    if (gl) {
      const handle = second.source.resource;
      second.destroy(true);
      const alive = gl.isTexture(handle);
      spatial.release(other);
      check(
        "destroying the borrower leaves the resolved texture alive until its owner releases it",
        alive && !gl.isTexture(handle),
        alive,
      );
    } else {
      const resource: GPUTexture = second.source.resource;
      second.destroy(true);
      const another = new Texture({
        source: new ExternalSource({ resource, renderer, width: 64, height: 64 }),
      });
      const retained = read(another)(32, 32);
      another.destroy(true);
      spatial.release(other);
      check(
        "a fresh borrower can sample the shared GPU texture after the first retires",
        close([retained], [[0, 255, 0, 255]]),
        retained,
      );
    }
    const resized = spatial.draw(scene, camera, key, 32, 16, neutral);
    check(
      "a new output allocation retires the prior texture",
      first.destroyed && first !== resized && resized.width === 32 && resized.height === 16,
      [first.destroyed, resized.width, resized.height],
    );
    near.visible = red.visible = false;
    far.material.color.set(0x808080);
    const modes = ["linear", "neutral", "agx", "aces"] as const;
    const exposed = modes.map((toneMapping) =>
      read(spatial.draw(scene, camera, key, 64, 64, { ...neutral, exposure: 2, toneMapping }))(
        32,
        32,
      ),
    );
    check(
      "2x linear, PBR Neutral, AgX and ACES exposure on sRGB 128",
      close(exposed, [
        [176, 176, 176, 255],
        [168, 168, 168, 255],
        [168, 168, 168, 255],
        [188, 188, 188, 255],
      ]),
      exposed,
    );
    // The right edge passes halfway through pixel 32, covering two of four samples.
    far.position.x = -31.5 / 32;
    for (const toneMapping of modes) {
      const edge = spatial.draw(scene, camera, key, 64, 64, { ...neutral, toneMapping });
      const coverage = [read(edge)(32, 32), read(edge, 1)(32, 32)];
      const mid = { linear: 64, neutral: 58, agx: 68, aces: 70 }[toneMapping];
      const reference = [mid, mid + 127].map((value) => [value, value, value, 255]);
      check(
        `MSAA ${toneMapping} coverage over black and white`,
        close(coverage, reference),
        coverage,
      );
    }
    far.position.x = 0;
    far.material.color.setRGB(2, 2, 2);
    const dim = () =>
      read(spatial.draw(scene, camera, key, 64, 64, { ...neutral, exposure: 0.25 }))(32, 32);
    spatial.beginFrame(1 / 60, "low");
    const low = dim();
    spatial.beginFrame(1 / 60, "high");
    const high = dim();
    check(
      "switching quality restores highlight range in the linear target",
      close(
        [low, high],
        [
          [137, 137, 137, 255],
          [188, 188, 188, 255],
        ],
      ),
      [low, high],
    );
    far.visible = false;
    const transparent = read(
      spatial.draw(scene, camera, key, 64, 64, { ...neutral, clearColor: 0xff88aa }),
    )(32, 32);
    check("zero alpha discards RGB", close([transparent], [[0, 0, 0, 255]]), transparent);
    // Read the linear scene as a texture before the post chain converts to sRGB.
    // sRGB 128 is 0.216 in linear space, or 28/255 at half coverage.
    const linear = [0, 0.5, 1].flatMap((clearAlpha) => {
      const texture = spatial.draw(scene, camera, key, 64, 64, {
        ...neutral,
        linearOutput: true,
        clearColor: 0x808080,
        clearAlpha,
      });
      return [read(texture)(32, 32), read(texture, 1)(32, 32)];
    });
    check(
      "linear output preserves premultiplied coverage over black and white",
      close(
        linear,
        [0, 255, 28, 155, 55, 55].map((value) => [value, value, value, 255]),
      ),
      linear,
    );
    const clear = spatial.draw(scene, camera, key, 64, 64, {
      ...neutral,
      clearColor: 0x804020,
      clearAlpha: 0.5,
    });
    renderer.render({ container: pattern, target: input, clear: true, clearColor: [0, 0, 0, 0] });
    const empty = Array.from(renderer.extract.pixels({ target: input }).pixels.slice(0, 4));
    check(
      "Pixi clears to transparent immediately after a tinted spatial pass",
      empty.every((channel) => channel === 0),
      empty,
    );
    const tinted = [read(clear)(32, 32), read(clear, 1)(32, 32)];
    check(
      "the clear color uses the same premultiplied output as geometry",
      close(tinted, [
        [64, 32, 16, 255],
        [191, 159, 143, 255],
      ]),
      tinted,
    );
    far.visible = true;
    far.material.color.set(0xffffff);
    const image = document.createElement("canvas");
    image.width = image.height = 4096;
    const pen = image.getContext("2d")!;
    pen.fillStyle = "red";
    pen.fillRect(0, 0, 2048, 4096);
    pen.fillStyle = "blue";
    pen.fillRect(2048, 0, 2048, 4096);
    const clamp = new CanvasTexture(image);
    clamp.colorSpace = SRGBColorSpace;
    clamp.offset.x = 1;
    const repeat = clamp.clone();
    repeat.wrapS = RepeatWrapping;
    const secondMaterial = new MeshBasicMaterial({ map: repeat });
    far.material.map = clamp;
    const sharedImages = shareModelTextures([far.material, secondMaterial]);
    spatial.uploadModelTexture!(clamp);
    spatial.bindModelTextures!([...sharedImages]);
    const original = far.material;
    const sampledColors = [];
    for (const material of [original, secondMaterial, original]) {
      far.material = material;
      material.needsUpdate = true;
      sampledColors.push(read(draw())(16, 32));
    }
    const extra = new Mesh(geometry, secondMaterial);
    scene.add(extra);
    const costs = measureScene(scene, []);
    check(
      "4096-square color storage serves clamp and repeat with one mip chain",
      costs.textureBytes - costs.mipBytes === 64 * 1024 * 1024 &&
        costs.textureBytes <= 86 * 1024 * 1024 &&
        costs.mipBytes > 0 &&
        close(sampledColors, [
          [0, 0, 255, 255],
          [255, 0, 0, 255],
          [0, 0, 255, 255],
        ]),
      { costs, sampledColors },
    );
    extra.removeFromParent();
    extra.dispose();
    secondMaterial.dispose();
    far.material.map = null;
    for (const texture of sharedImages) texture.dispose();
    repeat.dispose();
    image.width = image.height = 1;
    checkOpaqueSnapshot(spatial, read);
    checkMobileShadowCache(spatial, read);
    const sectors = new Scene();
    const material = await sectorMaterial();
    sectors.add(new Mesh(geometry, material));
    try {
      const at = read(
        spatial.draw(sectors, camera, sectors, 64, 64, {
          ...neutral,
          deband: false,
          linearOutput: true,
        }),
      );
      const counts = Array.from({ length: 32 }, (_, i) => at(i * 2 + 1, 32));
      check(
        "visibility masks preserve empty, single-bit and complete 32-bit ranges",
        counts.every((pixel) => pixel.every((value) => value === 255)),
        counts,
      );
    } finally {
      spatial.release(sectors);
      material.dispose();
    }
    if (opened.readsAstc) checkDeblocking(spatial, read);
    await checkSpatialFiltering(spatial, read, gpuCaps(renderer, "web").maxAnisotropy, ledger);
    far.material.transparent = true;
    far.material.needsUpdate = true;
    for (const [index, tint] of [0x804020, 0x208040, 0x402080, 0x808080].entries()) {
      pattern.addChild(
        new Sprite({
          texture: Texture.WHITE,
          tint,
          width: 32,
          height: 32,
          x: (index % 2) * 32,
          y: Math.floor(index / 2) * 32,
          alpha: (index + 1) / 4,
        }),
      );
    }
    const paint = () => {
      renderer.render({ container: pattern, target: input, clear: true, clearColor: [0, 0, 0, 0] });
      spatial.refresh(input);
    };
    paint();
    const sampled = spatial.sample(input);
    far.material.map = sampled;
    const roundtrip = draw();
    for (const background of [0, 1]) {
      const sample = read(roundtrip, background);
      const corners = [sample(8, 8), sample(56, 8), sample(8, 56), sample(56, 56)];
      const reference =
        background === 0
          ? [
              [32, 16, 8, 255],
              [16, 64, 32, 255],
              [48, 24, 96, 255],
              [128, 128, 128, 255],
            ]
          : [
              [223, 207, 199, 255],
              [143, 191, 159, 255],
              [112, 88, 160, 255],
              [128, 128, 128, 255],
            ];
      check(
        `2D → 3D → 2D keeps corner orientation and midtone alpha over ${background ? "white" : "black"}`,
        close(corners, reference),
        corners,
      );
    }
    pattern.children[3]!.tint = 0xff00ff;
    paint();
    far.material.map = spatial.sample(input);
    const refreshed = read(draw())(56, 56);
    check(
      "refresh updates the existing linear texture",
      far.material.map === sampled && close([refreshed], [[255, 0, 255, 255]]),
      refreshed,
    );
    const releaseA = spatial.retainCoverage(sampled)!;
    const releaseB = spatial.retainCoverage(sampled)!;
    pattern.children[3]!.tint = 0x00ffff;
    paint();
    const fresh = spatial.sample(input);
    const held = read(draw())(56, 56);
    far.material.map = fresh;
    const current = read(draw())(56, 56);
    releaseA();
    releaseA();
    const pending = ledger.reconcile();
    releaseB();
    const settled = ledger.reconcile();
    check(
      "two leases pin exact coverage until the final reader and recycle the old attachment",
      fresh !== sampled &&
        close(
          [held, current],
          [
            [255, 0, 255, 255],
            [0, 255, 255, 255],
          ],
        ) &&
        pending.retired === 1 &&
        settled.retired === 0 &&
        settled.outstandingReaders.size === 0,
      { held, current, pending, settled },
    );
    const beforeLoop = ledger.snapshot();
    for (let i = 0; i < 20; i++) {
      const release = spatial.retainCoverage(far.material.map)!;
      paint();
      far.material.map = spatial.sample(input);
      release();
    }
    check(
      "overlapping held coverage reuses two RGBA8 versions",
      ledger.snapshot().textures.created === beforeLoop.textures.created &&
        spatial.textureCosts?.().conversionBytes === 2 * 64 * 64 * 4,
      spatial.textureCosts?.(),
    );
    input.resize(16, 16);
    paint();
    const smaller = spatial.sample(input);
    check(
      "a resized Pixi source gets a fresh linear texture",
      smaller !== sampled && smaller.width === 16 && smaller.height === 16,
      [smaller.width, smaller.height],
    );
    const roles = (["color", "data"] as const).map((role) => {
      far.material.map = spatial.sample(atlas, role);
      return read(draw())(32, 32);
    });
    check(
      "atlas image color and numeric maps have distinct transfer functions",
      close(roles, [
        [128, 128, 128, 255],
        [188, 188, 188, 255],
      ]),
      roles,
    );
    atlas.destroy(true);
    input.resize(64, 64);
    paint();
    const region = () =>
      new Texture({
        source: input.source,
        frame: new Rectangle(0, 0, 64, 64),
        orig: new Rectangle(0, 0, 96, 80),
        trim: new Rectangle(24, 8, 64, 64),
        rotate: 2,
      });
    const rotated = region();
    const duplicate = region();
    const old = spatial.sample(rotated);
    const pin = spatial.retainCoverage(old)!;
    const sameRegion = spatial.sample(duplicate);
    rotated.destroy();
    const points = [
      [4, 32],
      [26, 20],
      [50, 20],
      [26, 44],
      [50, 44],
    ] as const;
    const corners = (background: number) => {
      const sample = read(draw(), background);
      return points.map(([x, y]) => sample(x, y));
    };
    far.material.map = old;
    const beforeUpdate = corners(0);
    pattern.children[0]!.tint = 0x00ff00;
    paint();
    input.source.update();
    const next = spatial.sample(duplicate);
    const oldAgain = corners(0);
    far.material.map = next;
    const afterUpdate = corners(0);
    const light = corners(1);
    pin();
    check(
      "rotated trim shares its region and keeps prior translucent coverage through updates",
      sameRegion === old &&
        next !== old &&
        close(beforeUpdate, oldAgain) &&
        !close(beforeUpdate, afterUpdate) &&
        close(
          [afterUpdate[0]!, light[0]!],
          [
            [0, 0, 0, 255],
            [255, 255, 255, 255],
          ],
        ),
      { beforeUpdate, oldAgain, afterUpdate, light },
    );
    duplicate.destroy();
    pattern.children[0]!.tint = 0x804020;
    input.resize(16, 16);
    paint();
    const raw = new Texture({
      source: new BufferImageSource({
        width: 1,
        height: 1,
        format: "rgba8unorm",
        alphaMode: "no-premultiply-alpha",
        resource: new Uint8Array([128, 64, 32, 128]),
      }),
    });
    far.material.map = spatial.sample(raw, "data");
    const numeric = read(draw())(32, 32);
    raw.destroy(true);
    check(
      "a straight-alpha image preserves numeric components",
      close([numeric], [[94, 69, 50, 255]]),
      numeric,
    );
    far.material.map = null;
    far.material.needsUpdate = true;
    const beforeSky = spatial.targetBytes();
    const straight = new Texture({
      source: new BufferImageSource({
        label: "dawn.srgba.png",
        width: 2,
        height: 1,
        format: "rgba8unorm-srgb",
        alphaMode: "no-premultiply-alpha",
        scaleMode: "nearest",
        resource: new Uint8Array([96, 32, 128, 0, 96, 32, 128, 255]),
      }),
    });
    const skyScene = new Scene();
    try {
      const surface = spatial.sample(straight, "color");
      skyScene.background = spatial.sample(straight, "sky");
      skyScene.environment = spatial.sample(straight, "environment");
      const at = read(spatial.draw(skyScene, camera, key, 64, 64, neutral))(8, 8);
      check(
        "the straight-sRGB panorama reads independent RGB from the material's native upload",
        textureStorage(surface) === textureStorage(skyScene.background) &&
          surface.magFilter !== skyScene.background.magFilter &&
          close([at], [[96, 32, 128, 255]]),
        at,
      );
    } finally {
      straight.destroy(true);
      skyScene.dispose();
    }
    const sky = RenderTexture.create({ width: 128, height: 64 });
    const secondSky = RenderTexture.create({ width: 128, height: 64 });
    const lighting = new Scene();
    const metal = new Mesh(
      new PlaneGeometry(1, 1),
      new MeshStandardMaterial({ metalness: 1, roughness: 0.1 }),
    );
    lighting.add(metal);
    const skyContent = new Container();
    const show = (color: number) => {
      renderer.render({ container: skyContent, target: sky, clear: true, clearColor: color });
      spatial.refresh(sky);
      lighting.background = spatial.sample(sky, "sky");
      lighting.environment = spatial.sample(sky, "environment");
      const frame = read(spatial.draw(lighting, camera, key, 64, 64, neutral));
      return [frame(8, 8), frame(32, 32)];
    };
    const events: { kind: string; owner: string; bytes: number }[] = [];
    const stop = ledger.trace(({ kind, owner, bytes }) => {
      if (owner.startsWith("spatial.environment") || owner === "spatial.sample")
        events.push({ kind, owner, bytes });
    });
    const warm = show(0xff0000);
    const firstSky = lighting.environment;
    const one = spatial.targetBytes() - beforeSky;
    const shared = spatial.sample(sky, "environment");
    const cool = show(0x00ff00);
    const refreshedSky = lighting.environment;
    const reused = spatial.targetBytes() - beforeSky;
    renderer.render({ container: skyContent, target: secondSky, clear: true });
    spatial.sample(secondSky, "environment");
    spatial.sample(secondSky, "sky");
    const two = spatial.targetBytes() - beforeSky;
    sky.destroy(true);
    const remaining = spatial.targetBytes() - beforeSky;
    secondSky.destroy(true);
    const released = spatial.targetBytes() - beforeSky;
    stop();
    skyContent.destroy();

    const panoramaCanvas = document.createElement("canvas");
    panoramaCanvas.width = 256;
    panoramaCanvas.height = 64;
    const paintImage = panoramaCanvas.getContext("2d")!;
    paintImage.fillStyle = "red";
    paintImage.fillRect(0, 0, 256, 64);
    const sourceImage = () => new ImageSource({ resource: panoramaCanvas });
    const panorama = new Texture({ source: sourceImage() });
    const backdrop = new Texture({ source: sourceImage(), frame: new Rectangle(128, 0, 128, 64) });
    const idle = new Texture({ source: sourceImage() });
    const lightMap = spatial.sample(panorama, "environment");
    const backdropMap = spatial.sample(backdrop, "sky");
    spatial.sample(idle);
    const unloaded: string[] = [];
    // Age the three resident images together, as if the last Pixi render preceded a pause.
    const { gc } = renderer;
    gc.now = performance.now() - gc.maxUnusedTime;
    for (const [name, texture] of Object.entries({ panorama, backdrop, idle })) {
      gc.addResource(texture.source, "resource");
      texture.source.on("unload", () => unloaded.push(name));
    }
    const showImages = (view: object) => {
      spatial.beginView();
      lighting.environment = spatial.sample(panorama, "environment");
      lighting.background = spatial.sample(backdrop, "sky");
      const frame = read(spatial.draw(lighting, camera, view, 64, 64, neutral));
      return [frame(8, 8), frame(32, 32)];
    };
    spatial.beginFrame(1 / 60);
    const mainView = showImages(key);
    gc.run();
    const secondView = showImages(other);
    check(
      "collection keeps the active environment and cropped sky across views and unloads the idle image",
      unloaded.length === 1 &&
        unloaded[0] === "idle" &&
        lighting.environment === lightMap &&
        lighting.background === backdropMap &&
        close(mainView, secondView) &&
        close(mainView, warm),
      { unloaded, mainView, secondView },
    );
    paintImage.fillStyle = "lime";
    paintImage.fillRect(0, 0, 256, 64);
    panorama.source.update();
    const previousSource = backdrop.source;
    backdrop.source = sourceImage();
    previousSource.destroy();
    const replaced = showImages(key);
    panorama.source.unload();
    const remainingEnvironment = spatial.textureCosts?.().environmentBytes;
    const reloaded = showImages(other);
    check(
      "a hot sky replacement and an environment update survive explicit unload and reload",
      close(replaced, cool) && remainingEnvironment === 0 && close(reloaded, cool),
      { replaced, remainingEnvironment, reloaded },
    );
    spatial.release(other);
    for (const texture of [panorama, backdrop, idle]) texture.destroy(true);
    metal.material.dispose();
    metal.geometry.dispose();
    lighting.dispose();
    check(
      "a refreshed live sky updates the background and metal reflection when the sky reads first",
      warm.every(([r, g]) => r! > 225 && g! < 3) && cool.every(([r, g]) => g! > 225 && r! < 3),
      { warm, cool },
    );
    // Six RGBA16F faces, with levels 256..1 for conversion and 256..8 for lighting.
    const scratch = 4_194_288;
    const sourceBytes = 43_692; // One sRGB 128×64 chain through 1×1.
    const cube = 4_193_280;
    const perSky = sourceBytes + cube;
    const expected = [sourceBytes, sourceBytes, cube, cube, scratch];
    const ledgerMatches = (kind: string) => {
      const bytes = events
        .filter((entry) => entry.kind === kind)
        .map((entry) => entry.bytes)
        .sort((a, b) => a - b);
      return (
        bytes.length === expected.length && bytes.every((value, index) => value === expected[index])
      );
    };
    check(
      "environment maps share one scratch cube, reuse filtered mips and release both",
      firstSky === shared &&
        firstSky === refreshedSky &&
        one === scratch + perSky &&
        reused === one &&
        two === one + perSky &&
        remaining === one &&
        ledgerMatches("create") &&
        ledgerMatches("release") &&
        released === 0,
      { one, reused, two, remaining, released, events },
    );
    if (gl) {
      const error = gl.getError();
      check("no WebGL errors before loss", error === gl.NO_ERROR, error);
      const extension = gl.getExtension("WEBGL_lose_context")!;
      const event = (type: string) =>
        new Promise((resolve) => canvas.addEventListener(type, resolve, { once: true }));
      const lost = event("webglcontextlost");
      const upload = new DataTexture(new Uint8Array([128, 64, 32, 255]), 1, 1);
      upload.onUpdate = () => extension.loseContext();
      upload.needsUpdate = true;
      far.material.map = upload;
      draw();
      if (!gl.isContextLost()) throw new Error("the Three upload did not trigger a context loss");
      await lost;
      const unavailable = !spatial.available && roundtrip.destroyed;
      upload.dispose();
      await new Promise(requestAnimationFrame);
      const restored = event("webglcontextrestored");
      extension.restoreContext();
      await restored;
      spatial.restore();
      paint();
      far.material.map = spatial.sample(input);
      const recovered = read(draw())(32, 32);
      check(
        "loss during a Three upload rebuilds both texture directions",
        unavailable && spatial.available && close([recovered], [[32, 16, 8, 255]]),
        recovered,
      );
    }
    await disposeThree();
    check(
      "spatial device releases every tracked allocation",
      ledger.reconcile().live === 0,
      ledger.reconcile(),
    );
    const owner = read(input)(8, 8);
    check(
      "Pixi still samples the original after Three teardown",
      close([owner], [[32, 16, 8, 255]]),
      owner,
    );
    const error = device ? await device.popErrorScope() : gl!.getError();
    check(
      "no mixed device errors",
      !error,
      error && typeof error === "object" ? error.message : error,
    );
  } finally {
    if (!disposed) await disposeThree();
    if (!atlas.destroyed) atlas.destroy(true);
    pattern.destroy({ children: true });
    input.destroy(true);
    target.destroy(true);
    layer.destroy({ children: true });
    renderer.destroy();
    device?.destroy();
  }
}
