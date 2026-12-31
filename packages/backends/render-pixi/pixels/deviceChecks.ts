import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { defineShader, Material, shaderHandle, type ShaderDef } from "@takten/render";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";

import type { PixiRender } from "../src/index";
import { IMAGES } from "./images";
import { check } from "./report";
import { makeApp, type Scene, type SceneOptions } from "./scene";

const GREEN = 0x00ff00;

async function green(s: Scene): Promise<boolean> {
  s.frame();
  const [r, g, b] = (await s.pixels()).at(200, 150);
  return r === 0 && g === 255 && b === 0;
}

const withSprite = async (options: SceneOptions) => {
  const s = await makeApp(400, 300, options);
  const sprite = s.sprite("white", 200, 150, 80, 80, 0, { tint: GREEN });
  await Effect.runPromise(s.assets.whenLoaded());
  return { s, sprite, render: s.render as PixiRender };
};

/** What the promise rejects with, or undefined. */
const errorOf = (promise: Promise<unknown>): Promise<string | undefined> =>
  promise.then(
    () => undefined,
    (error: unknown) => String(error),
  );

const NO_ADAPTER = { requestAdapter: async () => null } as unknown as GPU;

/** WebGPU was asked for, and something is wrong with it before anything is drawn. */
async function refused() {
  const limits = { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16 };
  const adapter = {
    info: {},
    features: new Set(),
    limits,
    requestDevice: () => Promise.reject(new Error("refused by the test")),
  };
  const gives = (found: object) =>
    ({ requestAdapter: async () => ({ ...adapter, ...found }) }) as unknown as GPU;
  const cases: Record<string, readonly [gpu: GPU, reason: string]> = {
    "no adapter": [NO_ADAPTER, "no adapter"],
    "a software adapter": [gives({ info: { isFallbackAdapter: true } }), "software"],
    "too few textures": [
      gives({ limits: { ...limits, maxSamplersPerShaderStage: 8 } }),
      "fewer than 16 textures",
    ],
    "a device that is refused": [gives({}), "refused a device: refused by the test"],
  };
  for (const [name, [gpu, reason]] of Object.entries(cases)) {
    const error = await errorOf(makeApp(400, 300, { backend: "webgpu", gpu }));
    check(`WebGPU with ${name}: an error that says so`, error?.includes(reason) === true, error);
    const { s, render } = await withSprite({ backend: "webgpu", gpu, fallback: true });
    const { backend, fallbackReason } = render;
    check(
      `WebGPU with ${name} and a fallback: WebGL2 draws, and the reason is known`,
      backend === "webgl2" && fallbackReason?.includes(reason) === true && (await green(s)),
      { backend, fallbackReason },
    );
    s.dispose();
  }

  // A published image goes through the browser's element-to-bitmap decode before GL uploads it.
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const { width, height, data } = IMAGES.ballWhite();
  const s = await makeApp(width, height, {
    backend: "webgpu",
    gpu: NO_ADAPTER,
    fallback: true,
    published,
  });
  s.sprite("ballWhite.png", width / 2, height / 2, width, height);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  const rgba = (await s.pixels()).all();
  s.dispose();
  // On black, a white disc's red channel equals its original alpha, even along the soft edge.
  let difference = 0;
  for (let i = 0; i < data.length; i += 4) {
    difference = Math.max(difference, Math.abs(rgba[i]! - data[i + 3]!));
  }
  check(
    "WebGL2 fallback preserves the alpha of a published soft edge",
    difference <= 2,
    difference,
  );
}

async function notAsked() {
  const { s, render } = await withSprite({ backend: "webgl2" });
  const drawn = await green(s);
  s.dispose();
  check(
    "without WebGPU turned on nothing asks the browser for it",
    drawn && render.backend === "webgl2" && s.askedForWebGPU === 0,
    { drawn, asked: s.askedForWebGPU },
  );
}

/** The game is wrong, so it has to show on every machine, also where WebGL2 draws in the end. */
async function withoutWgsl() {
  const def: ShaderDef = defineShader({
    name: "only-glsl",
    uniforms: {},
    fragment: "vec4 effect(vec2 uv) { return source(uv); }",
  });
  const draw = async (options: SceneOptions) => {
    const { s, sprite } = await withSprite(options);
    s.world.add(sprite, Material, { shader: shaderHandle(s.assets, def) });
    await Effect.runPromise(s.assets.whenLoaded());
    const error = await errorOf(green(s).then((ok) => (ok ? ok : Promise.reject("not green"))));
    s.dispose();
    return error;
  };
  const webgl2 = await draw({ backend: "webgl2" });
  check("a shader without WGSL draws on WebGL2", webgl2 === undefined, webgl2);
  const fallback = await draw({ backend: "webgpu", gpu: NO_ADAPTER, fallback: true });
  check(
    "a shader without WGSL is an error that names it, also after falling back",
    fallback?.includes('"only-glsl" has no wgsl') === true,
    fallback,
  );
}

/** Resolves with the next error that nothing caught, and keeps it from the report. */
const nextError = (): Promise<string> =>
  new Promise((resolve) => {
    const listener = (event: ErrorEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      // WebKit can reduce the event message to "Error" for a reported typed failure.
      resolve(String(event.error ?? event.message));
    };
    addEventListener("error", listener, { once: true, capture: true });
  });

async function withPlane(options: SceneOptions) {
  const s = await makeApp(400, 300, { ...options, graphics3D: true });
  const { world } = s;
  world.remove(s.camera, Camera2D);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 3 });
  world.add(camera, Camera3D);
  const plane = world.spawn();
  addTransform3D(world, plane);
  world.add(plane, Primitive3D, { kind: "plane" });
  world.add(plane, Surface3D, { kind: "basic", color: GREEN });
  return { s, render: s.render as PixiRender };
}

async function refusedProbe() {
  const reason = "offscreen canvas unavailable";
  const options: SceneOptions = {
    backend: "webgpu",
    platform: {
      createCanvas() {
        throw new Error(reason);
      },
    },
  };
  const error = await errorOf(withPlane(options));
  check(
    "strict mixed startup reports a failed offscreen probe",
    error?.includes(reason) === true,
    error,
  );
  let original: HTMLCanvasElement | undefined;
  const { s, render } = await withPlane({
    ...options,
    fallback: true,
    early: (canvas) => {
      original = canvas;
    },
  });
  try {
    check(
      "mixed startup failure leaves the original canvas for WebGL2",
      s.canvas === original &&
        render.backend === "webgl2" &&
        render.fallbackReason?.includes(reason) === true &&
        (await green(s)),
      render.fallbackReason,
    );
    await s.loseGpu();
    check(
      "a mixed WebGL2 restore redraws the current scene on the same canvas",
      s.canvas === original && (await green(s)),
      render.backend,
    );
  } finally {
    s.dispose();
  }
}

/** The device goes while the game runs: the first time there is a new one, the second time WebGL2 on a new canvas. */
async function lost(graphics3D = false) {
  const adapter = await (navigator.gpu as GPU | undefined)?.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter) {
    check(
      "no WebGPU here: losing its device and a refused canvas are NOT checked",
      true,
      undefined,
    );
    return;
  }
  if (graphics3D) await refusedProbe();
  const open = graphics3D ? withPlane : withSprite;
  const { s, render } = await open({ backend: "webgpu", fallback: true });
  const { canvas } = s;
  const seen: object[] = [];
  const look = async () => {
    seen.push({ backend: render.backend, green: await green(s), sameCanvas: s.canvas === canvas });
  };
  await look();
  await s.loseGpu();
  await look();
  await s.loseGpu();
  await look();
  check(
    "a lost WebGPU device: a new one draws, and after the second loss WebGL2 on a new canvas",
    JSON.stringify(seen) ===
      JSON.stringify([
        { backend: "webgpu", green: true, sameCanvas: true },
        { backend: "webgpu", green: true, sameCanvas: true },
        { backend: "webgl2", green: true, sameCanvas: false },
      ]),
    { seen, reason: render.fallbackReason },
  );
  s.dispose();

  const strict = await open({ backend: "webgpu" });
  await strict.s.loseGpu();
  const again = await green(strict.s);
  const error = nextError();
  strict.s.devices.at(-1)?.destroy();
  const message = await error;
  strict.s.frame();
  check(
    "without a fallback the second loss is an error",
    again && message.includes("lost for the second time") && strict.render.backend === "none",
    { again, message, backend: strict.render.backend },
  );
  strict.s.dispose();
  if (graphics3D) return;

  const taken = await errorOf(
    makeApp(400, 300, {
      backend: "webgpu",
      early: () => [...document.querySelectorAll("canvas")].at(-1)?.getContext("2d"),
    }),
  );
  check(
    "WebGPU with a canvas that gives no context: an error that says so",
    taken?.includes("the canvas gave no WebGPU context") === true,
    taken,
  );
}

export const DEVICE_SUITES: Record<string, () => Promise<unknown>> = {
  "spatial-astc": async () => (await import("./spatialAstc")).spatialAstc(),
  "spatial-device": async () => (await import("./spatialDeviceChecks")).spatialDeviceChecks(),
  "spatial-device-recovery": () => lost(true),
  "webgpu-refused": refused,
  "webgpu-not-asked": notAsked,
  "webgpu-without-wgsl": withoutWgsl,
  "webgpu-lost": lost,
};
