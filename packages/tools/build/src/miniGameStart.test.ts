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

const MAIN = `import { Assets, assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect } from "effect";

const spawn = (app) => {
  const { world } = app;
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
      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
      .use(cameraPlugin)
      .startup(spawn);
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

/** What a WebGL2 context answers to Pixi. `onScreen` is called when the screen itself is drawn to. */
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
    getParameter: () => 16,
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
 * Runs `game.js` with the globals that the hosts document and nothing else of a browser. Resolves once the
 * screen is drawn to, and rejects with what the player is told otherwise.
 */
function play(code: string, name: "wx" | "tt"): Promise<Gpu & Disposable> {
  let ended = false;
  const end = () => void (ended = true);
  const gpu = { images: [], shaders: [], lost: false, [Symbol.dispose]: end };
  const { promise, resolve, reject } = Promise.withResolvers<typeof gpu>();
  const gl = fakeGl(gpu, () => resolve(gpu));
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
    showModal: ({ content }: { content: string }) => reject(new Error(content)),
  };
  const host = new Proxy(known, { get: (o, key) => Reflect.get(o, key) ?? (() => ({})) });
  const quiet = { log() {}, info() {}, debug() {}, warn() {}, error() {} };
  const globals = createContext({
    [name]: host,
    console: quiet,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (draw: (time: number) => void) =>
      ended ? 0 : Number(setTimeout(draw, 1, performance.now())),
    cancelAnimationFrame: clearTimeout,
  });
  runInContext(code, globals);
  return promise;
}

test("a mini game draws on a host without the globals of a browser", async () => {
  const root = join(temp, "game");
  const files = {
    "takten.json": JSON.stringify({ name: "game" }),
    "src/main.ts": MAIN,
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`,
    "scenes/main.scene": `{"entities":{}}`,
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
          const { dir, problems } = yield* build.stage(target, join(temp, target));
          expect(problems).toEqual([]);
          yield* Effect.tryPromise({
            try: async () => {
              using gpu = await play(await Bun.file(join(dir, "game.js")).text(), name);
              const hasEgg = () =>
                gpu.images.some((image) => image?.constructor.name === "HostImage");
              expect(hasEgg()).toBe(true);
              // Phones take it literally, and distances above 256 px overflow. The others only test the driver.
              const drawing = gpu.shaders.filter((source) => source.startsWith("#version 300 es"));
              expect(drawing.filter((source) => source.includes("precision mediump"))).toEqual([]);

              // The host takes the GPU away and gives it back, e.g. while the game is in the background.
              gpu.lost = true;
              await Bun.sleep(50);
              gpu.images.length = 0;
              gpu.lost = false;
              while (!hasEgg()) await Bun.sleep(5);
            },
            catch: (cause) => cause,
          });
        }
      }),
    ),
  );
});
