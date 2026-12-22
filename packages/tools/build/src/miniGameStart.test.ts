import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";

import { BuildServiceKey, buildTools } from "./index";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-mini-game-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const main = (mode: string) => `import { Assets, assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
${
  mode === "transform-only"
    ? `import { defineScene, sceneEntity } from "@takten/scene/runtime";
import { GlobalTransform3D, transform3D } from "@takten/transform";
export const scenes = [defineScene({
  id: "main", layout: "scenes/main.scene",
  onEnter({ world }) {
    const box = sceneEntity(world, "box");
    if (!world.has(box, GlobalTransform3D) || world.get(box, GlobalTransform3D).m03 !== 8) {
      throw new Error("missing initial 3D world position");
    }
  }
})];`
    : ""
}
${
  mode === "spatial"
    ? `import { graphics3D, Primitive3D } from "@takten/graphics3d";
import { Camera3D } from "@takten/camera";
import { addTransform3D } from "@takten/transform";`
    : ""
}

const spawn = (app) => {
  const { world } = app;
  ${
    mode === "spatial"
      ? `const eye = world.spawn();
  addTransform3D(world, eye, { z: 5 });
  world.add(eye, Camera3D, {});
  const box = world.spawn();
  addTransform3D(world, box);
  world.add(box, Primitive3D, {});`
      : ""
  }
  const camera = world.spawn();
  addTransform(world, camera);
  world.add(camera, Camera2D, {});
  const sprite = world.spawn();
  addTransform(world, sprite);
  world.add(sprite, Sprite, { texture: app.get(Assets).texture("egg.png") });
};
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp(options)
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      ${mode === "transform-only" ? ".use(transform3D())" : ""}
      ${mode === "spatial" ? ".use(graphics3D())" : ""}
      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
      .startup((app) => {
        const handle = platform.clock.requestFrame(() => { throw new Error("cancelled frame ran"); });
        platform.clock.cancelFrame(handle);
        spawn(app);
      });
  });
`;

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg==",
  "base64",
);

/** What the GPU got. */
interface Gpu {
  readonly images: unknown[];
  readonly shaders: string[];
  /** The test decides. */
  lost: boolean;
}

/** What a WebGL2 context answers to Pixi and Three. `onScreen` reports a draw to the screen. */
function fakeGl(gpu: Gpu, onScreen: () => void) {
  let framebuffer: unknown = null;
  const draw = () => {
    if (framebuffer === null) onScreen();
  };
  const constants = new Map<PropertyKey, number>();
  const calls: Record<string, (...args: never[]) => unknown> = {
    bindFramebuffer: (_target: number, bound: unknown) => void (framebuffer = bound),
    drawArrays: draw,
    drawElements: draw,
    drawArraysInstanced: draw,
    drawElementsInstanced: draw,
    shaderSource: (_shader: unknown, source: string) => void gpu.shaders.push(source),
    texImage2D: (...args: unknown[]) => void gpu.images.push(args.at(-1)),
    texSubImage2D: (...args: unknown[]) => void gpu.images.push(args.at(-1)),
    getContextAttributes: () => ({ alpha: false, antialias: false, stencil: true }),
    getExtension: () => null,
    getParameter: (key: number) => {
      if (key === constants.get("VERSION")) return "WebGL 2.0";
      if (key === constants.get("SCISSOR_BOX") || key === constants.get("VIEWPORT"))
        return [0, 0, 300, 150];
      return 16;
    },
    getFramebufferAttachmentParameter: () => ({}),
    isTexture: () => true,
    getProgramInfoLog: () => "",
    getShaderInfoLog: () => "",
    getError: () => 0,
    getShaderPrecisionFormat: () => ({ precision: 23 }),
    getShaderParameter: () => true,
    // Compiled and linked, without attributes and uniforms.
    getProgramParameter: (_program: unknown, asked: number) =>
      asked === constants.get("LINK_STATUS") ? true : 0,
    isContextLost: () => gpu.lost,
  };
  return new Proxy(calls, {
    get(_, key) {
      const name = String(key);
      if (name in calls) return calls[name];
      if (name.startsWith("create")) return () => ({});
      if (!/^[A-Z][A-Z0-9_]*$/.test(name)) return () => undefined;
      if (!constants.has(name)) constants.set(name, constants.size + 1);
      return constants.get(name);
    },
  });
}

/**
 * Runs `game.js` with the globals that the hosts document and nothing else of a browser.
 * Drive display frames independently of the game's timers and image loads.
 */
async function play(code: string, name: "wx" | "tt") {
  let handle = 0;
  let draws = 0;
  let failure: Error | undefined;
  const frames = new Map<number, FrameRequestCallback>();
  const advance = (reverse = false) => {
    const entries = [...frames];
    if (reverse) entries.reverse();
    for (const [id, callback] of entries) {
      if (frames.delete(id)) callback(performance.now());
    }
    if (failure) throw failure;
  };
  const gpu: Gpu = { images: [], shaders: [], lost: false };
  const gl = fakeGl(gpu, () => draws++);
  const canvases: object[] = [];
  const createCanvas = () => {
    const main = canvases.length === 0;
    // A canvas keeps the kind of its first context. It is no event target and no element.
    let kind: string | undefined;
    const context2d = new Proxy({}, { get: () => () => undefined });
    const canvas = {
      width: 300,
      height: 150,
      getContext(asked: string) {
        kind ??= asked;
        if (asked !== kind) return null;
        return asked === "2d" ? context2d : main ? gl : null;
      },
    };
    canvases.push(canvas);
    return canvas;
  };
  class HostImage {
    width = 1;
    height = 1;
    onload = () => {};
    set src(_: string) {
      setTimeout(() => this.onload(), 1);
    }
  }
  const view = { windowWidth: 800, windowHeight: 400, pixelRatio: 2 };
  const known = {
    env: { USER_DATA_PATH: "wxfile://usr" },
    getPerformance: () => performance,
    getWindowInfo: () => view,
    getSystemInfoSync: () => view,
    getAppBaseInfo: () => ({ language: "zh_CN" }),
    createCanvas,
    createImage: () => new HostImage(),
    showModal: ({ content }: { content: string }) => {
      failure = new Error(content);
    },
  };
  const host = new Proxy(known, { get: (o, key) => Reflect.get(o, key) ?? (() => ({})) });
  const quiet = { log() {}, info() {}, debug() {}, warn() {}, error() {} };
  const globals = createContext(
    {
      [name]: host,
      console: quiet,
      setTimeout,
      clearTimeout,
      requestAnimationFrame(draw: FrameRequestCallback) {
        frames.set(++handle, draw);
        return handle;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  runInContext(code, globals);
  const deadline = performance.now() + 10_000;
  while (!draws) {
    if (performance.now() > deadline) throw new Error(`${name} did not draw a first frame`);
    await Bun.sleep(1);
    advance();
  }
  return { gpu, advance, draws: () => draws };
}

test.each([
  ["2D", false],
  ["transform-only", false],
  ["spatial", false],
  ["spatial", true],
] as const)(
  "a %s mini game draws without browser globals (code splitting: %s)",
  async (mode, split) => {
    const spatial = mode === "spatial";
    const transformOnly = mode === "transform-only";
    const projectName = split ? mode + "-split" : mode;
    const root = join(temp, projectName);
    const files = {
      "takten.json": JSON.stringify({
        name: "game",
        plugins: split
          ? [{ use: "@takten/build/subpackages", config: { entries: { extra: "src/extra.ts" } } }]
          : [],
        ...(transformOnly && { startScene: { id: "main" } }),
      }),
      "src/main.ts": main(mode),
      ...(split && { "src/extra.ts": "export const score = 5;" }),
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring } from "@takten/transform/authoring";
export const registry = new ComponentRegistry().use(authoring);
`,
      "scenes/main.scene": JSON.stringify({
        entities: transformOnly ? { box: { Transform3D: { x: 8 } } } : {},
      }),
      "assets/egg.png": PNG,
    };
    for (const [path, data] of Object.entries(files)) await Bun.write(join(root, path), data);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          const build = yield* host.service(BuildServiceKey);
          for (const [target, name] of [
            ["wechat", "wx"],
            ["douyin", "tt"],
          ] as const) {
            const { dir, problems, modules } = yield* build.stage(
              target,
              join(temp, projectName + "-" + target),
            );
            expect(problems).toEqual([]);
            expect(
              modules.filter((path) => path.endsWith("/three/build/three.core.js")),
            ).toHaveLength(spatial ? 1 : 0);
            expect(modules.join("\n")).not.toMatch(
              /three\.webgpu|\/controls\/|gltf-validator|@gltf-transform/,
            );
            yield* Effect.tryPromise({
              try: async () => {
                const script = await Bun.file(join(dir, "game.js")).text();
                expect(script).toStartWith("// @takten/utf8-prelude:start");
                expect(script).not.toMatch(/\bimport\s*\(/);
                if (spatial) {
                  for (const missing of ["WeakRef", "FinalizationRegistry"]) {
                    expect(() =>
                      runInContext(script, createContext({ [missing]: undefined })),
                    ).toThrow(`${target} graphics3D requires ${missing}`);
                  }
                }
                const { gpu, advance, draws } = await play(script, name);
                const hasEgg = () =>
                  gpu.images.some((image) => image?.constructor.name === "HostImage");
                expect(hasEgg()).toBe(true);
                // Phones take it literally, and distances above 256 px overflow. The others only test the driver.
                const drawing = gpu.shaders.filter((source) =>
                  source.startsWith("#version 300 es"),
                );
                expect(drawing.filter((source) => source.includes("precision mediump"))).toEqual(
                  [],
                );
                expect(
                  drawing.some((source) => source.includes("uniform mat4 modelViewMatrix")),
                ).toBe(spatial);

                // The host takes the GPU away and gives it back, e.g. while the game is in the background.
                gpu.lost = true;
                const before = draws();
                advance();
                expect(draws()).toBe(before);
                gpu.images.length = 0;
                gpu.lost = false;
                // A game frame may see a live context before the platform signals restoration.
                advance(true);
                advance();
                expect(draws()).toBeGreaterThan(before);
                expect(hasEgg()).toBe(true);
              },
              catch: (cause) => cause,
            });
          }
        }),
      ),
    );
  },
);
