import { PhysicalResourceLedger } from "@takten/render";
import { Effect, Exit } from "effect";
import {
  BufferImageSource,
  Container,
  ExternalSource,
  Rectangle,
  RenderTexture,
  Sprite,
  Texture,
} from "pixi.js";
import {
  DataTexture,
  CanvasTexture,
  RepeatWrapping,
  SRGBColorSpace,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PlaneGeometry,
  Scene,
} from "three";
import { openWebGL2, type RendererOptions } from "../src/device";
import { shareModelTextures } from "../src/three/modelTextures";
import { measureScene } from "../src/three/measure";
import { loadWebGPU } from "../src/programs";
import { check, close } from "./report";
import { BACKEND } from "./scene";
import { checkIdBytes } from "./spatialPickChecks";

const neutral = { clearColor: 0, clearAlpha: 0, exposure: 1, filmic: false };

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
  const read = (texture: Texture, background = 0) => {
    picture.texture = texture;
    renderer.render({
      container: layer,
      target,
      clear: true,
      clearColor: [background, background, background, 1],
    });
    const { pixels } = renderer.extract.pixels({ target });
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
    const exposed = [false, true].map((filmic) =>
      read(spatial.draw(scene, camera, key, 64, 64, { ...neutral, exposure: 2, filmic }))(32, 32),
    );
    check(
      "2x linear and ACES exposure on sRGB 128",
      close(exposed, [
        [176, 176, 176, 255],
        [188, 188, 188, 255],
      ]),
      exposed,
    );
    // The right edge passes halfway through pixel 32, covering two of four samples.
    far.position.x = -31.5 / 32;
    for (const filmic of [false, true]) {
      const edge = spatial.draw(scene, camera, key, 64, 64, { ...neutral, filmic });
      const coverage = [read(edge)(32, 32), read(edge, 1)(32, 32)];
      const mid = filmic ? 70 : 64;
      const reference = [mid, mid + 127].map((value) => [value, value, value, 255]);
      check(
        `MSAA ${filmic ? "ACES" : "neutral"} coverage over black and white`,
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
    const sky = RenderTexture.create({ width: 128, height: 64 });
    const secondSky = RenderTexture.create({ width: 128, height: 64 });
    const observeSky = (texture: RenderTexture) => {
      renderer.render({ container: pattern, target: texture, clear: true });
      spatial.refresh(texture);
      return spatial.sample(texture, "environment");
    };
    const firstSky = observeSky(sky);
    const one = spatial.targetBytes() - beforeSky;
    const shared = spatial.sample(sky, "environment");
    const refreshedSky = observeSky(sky);
    const reused = spatial.targetBytes() - beforeSky;
    observeSky(secondSky);
    const two = spatial.targetBytes() - beforeSky;
    sky.destroy(true);
    const remaining = spatial.targetBytes() - beforeSky;
    secondSky.destroy(true);
    const released = spatial.targetBytes() - beforeSky;
    // Six RGBA16F faces, with levels 256..1 for conversion and 256..8 for lighting.
    const scratch = 4_194_288;
    const perSky = 128 * 64 * 8 + 4_193_280;
    check(
      "environment maps share one scratch cube, reuse filtered mips and release both",
      firstSky === shared &&
        firstSky === refreshedSky &&
        one === scratch + perSky &&
        reused === one &&
        two === one + perSky &&
        remaining === one &&
        released === 0,
      { one, reused, two, remaining, released },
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
