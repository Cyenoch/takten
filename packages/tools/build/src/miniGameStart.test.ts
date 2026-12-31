import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { brotliDecompressSync } from "node:zlib";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { createHostEffect } from "@takten/tools-host";
import { Effect } from "effect";
import { DataTexture, FloatType, RGBAFormat } from "three";
import { EXRExporter } from "three/addons/exporters/EXRExporter.js";

import { BuildServiceKey, buildTools, captureBuildInputs, hashCode } from "./index";
import { decodeDeviceTrace } from "./runtime/deviceProtocol";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-mini-game-test-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const solverKey = "wasm/rapier_wasm3d_bg.wasm";
const main = (
  mode: string,
  solver: boolean,
  effects: boolean,
  split: boolean,
) => `${split ? 'import { requireSubpackage } from "@project/subpackages"; import { shared } from "./shared";' : ""}
import { Assets, assetsPlugin } from "@takten/assets";
import { Camera2D, cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender } from "@takten/render-pixi";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, addTransform3D, transformPlugin } from "@takten/transform";
import { physics3dPlugin, Physics3D, RigidBody3D, Collider3D } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Effect } from "effect";
${
  effects
    ? `import { VisualEffects, visualEffectsPlugin } from "@takten/animation/vfx";
${
  mode === "spatial"
    ? 'import { spatialEffects } from "@takten/animation/vfx/spatial";'
    : `import { particlesPlugin } from "@takten/particles";
import { pixiParticles } from "@takten/render-pixi";
import { particleEffects } from "./recipes";`
}`
    : ""
}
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
    ? `import { Environment3D, graphics3D, Primitive3D } from "@takten/graphics3d";
import { Camera3D } from "@takten/camera";`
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
  world.add(box, Primitive3D, {});
  ${
    split && !solver
      ? `globalThis.loadPanoramas = () => Effect.runPromise(Effect.gen(function* () {
    const assets = app.get(Assets);
    const before = assets.retainedBytes();
    const sun = assets.texture("sun.hdr");
    const hall = assets.texture("hall.exr");
    yield* assets.whenLoaded([sun, hall]);
    world.add(eye, Environment3D, { image: hall });
    return assets.retainedBytes() - before;
  }));`
      : ""
  }`
      : ""
  }
  ${
    solver
      ? `
  const ground = world.spawn();
  addTransform3D(world, ground, {y: -0.5});
  world.add(ground, RigidBody3D, {type: "fixed"});
  world.add(ground, Collider3D, {});
  const falling = ${mode === "spatial" ? "box" : "world.spawn()"};
  ${mode === "spatial" ? "" : "addTransform3D(world, falling);"}
  world.add(falling, RigidBody3D, {type: "dynamic"});
  world.add(falling, Collider3D, {});
  app.step();
  const physics = app.get(Physics3D);
  if (!physics.pairs().length) throw new Error("missing first contact");
  const checkpoint = world.snapshot();
  const hash = world.stateHash();
  app.step();
  world.restore(checkpoint);
  if (hash !== world.stateHash() || !physics.occluded({x: 0, y: 2, z: 0}, {x: 0, y: -1, z: 0}, 4))
    throw new Error("Rapier checkpoint failed to restore");`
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
    ${
      split
        ? `globalThis.loadExtra = () => Effect.runPromise(Effect.gen(function* () {
      yield* platform.loadSubpackage("extra");
      const extra = requireSubpackage("extra");
      const level = yield* Effect.promise(() => extra.level());
      return { shared: extra.token === shared, label: level.label, env: level.env };
    }));`
        : ""
    }
    return createApp(${effects ? "{ ...options, presentationEntities: 16 }" : "options"})
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      ${mode === "transform-only" ? ".use(transform3D())" : ""}
      ${mode === "spatial" ? ".use(graphics3D())" : ""}
      ${solver ? ".use(physics3dPlugin({ backend: rapierPhysics3d() }))" : ""}
      .use(platform.name === "headless" ? headlessRender({ platform }) : pixiRender())
      ${
        effects
          ? `${
              mode === "spatial"
                ? ".use(visualEffectsPlugin({platform, spatial: spatialEffects}))"
                : ".use(particlesPlugin({platform, effects: particleEffects})).use(pixiParticles()).use(visualEffectsPlugin({platform}))"
            }
      .presentationFrame("impact", app => {
        let stop;
        return () => {
          stop ??= app.get(VisualEffects).play(app.get(Assets).asset("vfx", "impact.vfx.json"), {seed: 7});
        };
      })`
          : ""
      }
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
async function play(code: string, name: "wx" | "tt", dir: string) {
  const loaded: string[] = [];
  const wasm = {
    async instantiate(path: string, imports: WebAssembly.Imports) {
      loaded.push(path);
      const file = await Bun.file(join(dir, path)).bytes();
      const bytes = path.endsWith(".br") ? new Uint8Array(brotliDecompressSync(file)) : file;
      expect(Bun.SHA256.hash(bytes, "hex")).toBe(rapier3dIdentity.sha256);
      return WebAssembly.instantiate(bytes, imports);
    },
  };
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
  let hide: () => void;
  let show: () => void;
  const known = {
    env: { USER_DATA_PATH: "wxfile://usr" },
    getPerformance: () => performance,
    getWindowInfo: () => view,
    getSystemInfoSync: () => view,
    getAppBaseInfo: () => ({ language: "zh_CN" }),
    createCanvas,
    createImage: () => new HostImage(),
    onHide: (listener: () => void) => {
      hide = listener;
    },
    onShow: (listener: () => void) => {
      show = listener;
    },
    getFileSystemManager: () => ({
      readFile({
        filePath,
        encoding,
        success,
      }: {
        filePath: string;
        encoding?: "utf8";
        success(result: { data: string | ArrayBuffer }): void;
      }) {
        loaded.push(filePath);
        const file = Bun.file(join(dir, filePath));
        void (encoding ? file.text() : file.arrayBuffer()).then((data) => success({ data }));
      },
    }),
    loadSubpackage({ name, success }: { name: string; success(): void }) {
      loaded.push(name);
      runInContext(readFileSync(join(dir, "subpackages", name, "game.js"), "utf8"), globals);
      success();
    },
    showModal: ({ content }: { content: string }) => {
      failure = new Error(content);
    },
  };
  const host = new Proxy(known, { get: (o, key) => Reflect.get(o, key) ?? (() => ({})) });
  const quiet = { log() {}, info() {}, debug() {}, warn() {}, error() {} };
  const globals = createContext(
    {
      [name]: host,
      [name === "wx" ? "WXWebAssembly" : "TTWebAssembly"]: wasm,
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
  return {
    globals,
    gpu,
    advance,
    draws: () => draws,
    loaded,
    hide: () => hide(),
    show: () => show(),
  };
}

test.each([
  ["2D", false, false],
  ["transform-only", false, false],
  ["spatial", false, false],
  ["spatial", true, false],
  ["2D", false, true],
  ["spatial", true, true],
] as const)(
  "a %s mini game draws without browser globals (code splitting: %s, physics3D: %s)",
  async (mode, split, solver) => {
    const spatial = mode === "spatial";
    const transformOnly = mode === "transform-only";
    const effects = !transformOnly && !solver && !split;
    const panoramas = spatial && split && !solver;
    const projectName = mode + (split ? "-split" : "") + (solver ? "-solver" : "");
    const root = join(temp, projectName);
    const files = {
      "takten.json": JSON.stringify({
        name: "game",
        plugins:
          split || solver
            ? [
                ...(panoramas ? [{ use: "@takten/media/models" }] : []),
                {
                  use: "@takten/build/subpackages",
                  config: {
                    ...(split && { entries: { extra: "src/extra.ts" } }),
                    ...(solver && {
                      wasm: { wechat: { physics: [solverKey] }, douyin: { physics: [solverKey] } },
                    }),
                  },
                },
              ]
            : [],
        ...(transformOnly && { startScene: { id: "main" } }),
      }),
      "src/main.ts": main(mode, solver, effects, split),
      ...(effects && {
        "assets/impact.vfx.json": JSON.stringify({
          formatVersion: 2,
          space: spatial ? "spatial" : "planar",
          ...(!spatial && {
            definitions: {
              spark: {
                kind: "emitter",
                capacity: 1,
                lifetime: 1,
                bursts: [{ at: 0, count: 1 }],
                spawn: [{ id: "tint", write: "intensity", graph: { id: "gain" } }],
              },
              gain: {
                kind: "behavior",
                nodes: { bright: { op: "constant", value: 0.75 } },
                output: { node: "bright", port: "value" },
              },
            },
          }),
          layers: [
            ...(spatial
              ? []
              : [
                  {
                    id: "spark",
                    start: 0,
                    duration: 1,
                    source: { program: { id: "spark" }, output: { size: 2, color: 0xffffff } },
                  },
                ]),
            {
              id: "glow",
              start: 0,
              duration: 1,
              source: spatial ? { billboard: "egg.png" } : { recipe: "flash" },
            },
          ],
        }),
        "src/recipes.ts": `export const particleEffects = {
          flash: {max:1,loop:false,lifetime:1,bursts:[{at:0,count:1}],textures:["egg.png"]}
        };`,
      }),
      ...(split && {
        "src/shared.ts": "export const shared = {};",
        "src/extra.ts":
          'export { shared as token } from "./shared"; export const level = () => import("./level");',
        "src/level.ts": `export const label = "./chunk-12345678.js";
          export const env = { ...import.meta?.env };`,
      }),
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring } from "@takten/transform/authoring";
${solver ? 'import { authoring as physics } from "@takten/physics3d/authoring";' : ""}
export const registry = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(authoring${solver ? ", physics" : ""});
${effects && !spatial ? 'export { particleEffects } from "./recipes";' : ""}
`,
      "scenes/main.scene": JSON.stringify({
        entities: transformOnly ? { box: { Transform3D: { x: 8 } } } : {},
      }),
      "assets/egg.png": PNG,
    };
    for (const [path, data] of Object.entries(files)) await Bun.write(join(root, path), data);
    if (panoramas) {
      const header = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 1 +X 1\n");
      await Bun.write(join(root, "assets/sun.hdr"), new Uint8Array([...header, 128, 64, 32, 131]));
      const image = new DataTexture(new Float32Array([1, 2, 4, 1]), 1, 1, RGBAFormat, FloatType);
      try {
        await Bun.write(join(root, "assets/hall.exr"), await new EXRExporter().parse(image));
      } finally {
        image.dispose();
      }
    }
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
            const {
              dir,
              problems,
              modules,
              buildId,
              files: output,
            } = yield* build.stage(target, join(temp, projectName + "-" + target));
            expect(problems).toEqual([]);
            expect(modules.some((path) => path.endsWith("/rapier_wasm3d_bg.js"))).toBe(solver);
            expect(modules.some((path) => path.endsWith("/rapier_wasm3d_bg.wasm"))).toBe(solver);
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
                const { globals, gpu, advance, draws, loaded, hide, show } = await play(
                  script,
                  name,
                  dir,
                );
                const file = "subpackages/physics/" + solverKey + (name === "tt" ? ".br" : "");
                expect(globals.engineDevice).toBeUndefined();
                expect(loaded).toEqual([
                  "runtime",
                  ...(solver ? ["physics", file] : effects ? ["assets/impact.vfx.json"] : []),
                ]);
                if (split) {
                  expect(await globals.loadExtra()).toEqual({
                    shared: true,
                    label: "./chunk-12345678.js",
                    env: { PLATFORM: target, BUILD_ID: buildId },
                  });
                  expect(loaded.at(-1)).toBe("extra");
                }
                if (panoramas) {
                  const before = loaded.length;
                  expect(await globals.loadPanoramas()).toBe(16);
                  const paths = output
                    .filter((f) => f.asset === "sun.hdr" || f.asset === "hall.exr")
                    .map((f) => f.path);
                  expect(paths).toHaveLength(2);
                  expect(paths.every((path) => path.endsWith(".bin"))).toBe(true);
                  expect(loaded.slice(before).sort()).toEqual(paths.sort());
                  advance();
                  // This host advertises no float color attachment. Its EXR pixel
                  // [1, 2, 4] reaches the upload as [1, 2, 4] / 5 in linear RGBA8.
                  const pixels = gpu.images
                    .filter(ArrayBuffer.isView)
                    .filter((view) => view.byteLength === 4);
                  expect(
                    pixels.map((view) =>
                      Array.from(new Uint8Array(view.buffer, view.byteOffset, 4)),
                    ),
                  ).toContainEqual([51, 102, 204, 255]);
                }
                if (effects) {
                  const visible = draws();
                  hide();
                  advance();
                  expect(draws()).toBe(visible);
                  show();
                  advance();
                  expect(draws()).toBeGreaterThan(visible);
                }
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

test("WeChat and Douyin replay the same 900 game snapshots with a visual forest and with its art stripped", async () => {
  type Sample = { bytes: Uint8Array; hash: number; input: Uint8Array; ids: number[] };
  const baseline: Sample[] = [];
  const { grove } = await import("../../media/tests/levelFixture");
  const model = await grove();
  for (const art of [true, false]) {
    const root = join(temp, art ? "forest" : "clearing");
    const scene = "scenes/main.scene";
    const source = {
      "takten.json": JSON.stringify({
        name: "bindings",
        startScene: scene,
        plugins: [{ use: "@takten/media/models" }],
        subpackages: { art: ["egg.png"] },
      }),
      "assets/egg.png": PNG,
      "assets/panel.glb": model,
      "assets/panel.lod": JSON.stringify({ source: "panel.glb", ratio: 0.5, error: 0.01 }),
      [scene]: JSON.stringify({
        entities: {
          camera: { Camera2D: {}, Transform2D: {} },
          trunk: { Transform3D: { x: 2 } },
          ...(art && { fir: { domain: "presentation", parent: "trunk", Transform3D: { y: 3 } } }),
        },
      }),
      "prefabs/tree.prefab": JSON.stringify({
        root: "tree",
        dynamicBinding: { sources: ["tree", "branch"], appearances: ["winter"] },
        entities: {
          tree: { Transform3D: {} },
          branch: { parent: "tree", Transform3D: { z: 2 } },
          ...(art && {
            leaves: { parent: "branch", domain: "presentation", Transform3D: { y: 1 } },
          }),
        },
      }),
      "src/authoring.ts": `import {ComponentRegistry} from "@takten/scene";
        import {Transform2D,Transform3D} from "@takten/transform";
        import {Camera2D} from "@takten/camera";
        export const registry=new ComponentRegistry().register(Transform2D).register(Transform3D).register(Camera2D);`,
      "src/main.ts": `import {createApp} from "@takten/core";
        import {Effect} from "effect";
        import {assetsPlugin} from "@takten/assets";
        import {cameraPlugin} from "@takten/camera";
        import {Sprite,spritePlugin} from "@takten/sprite";
        import {Assets} from "@takten/assets";
        import {addTransform} from "@takten/transform";
        import {transformPlugin,transform3D} from "@takten/transform";
        import {pixiRender} from "@takten/render-pixi";
        import {SceneInput,loadPrefab,spawnPrefabPart,sceneEntity,presentationOf,presentationRevision} from "@takten/scene/runtime";
        import {documents} from "@project/documents";
        export const inputs=[];
        export const startupSubpackages=["art"];
        export const configure=options=>Effect.succeed(createApp({...options,maxEntities:32,presentationEntities:16,seed:42})
          .use(transformPlugin).use(transform3D()).use(assetsPlugin).use(spritePlugin).use(cameraPlugin).use(pixiRender())
          .startup(app=>{
            const world=app.world;
            const image=world.spawn();
            addTransform(world,image);
            world.add(image,Sprite,{texture:app.get(Assets).texture("egg.png")});
            app.setStepper(()=>({steps:0,alpha:1}));
            globalThis.replay=()=>{
              const prefab=loadPrefab(documents["prefabs/tree.prefab"],{components:app.components,relations:app.relations,resolveAsset:()=>0});
              const tree=sceneEntity(world,"trunk");
              const samples=[];
              let branch;
              for(let step=0;step<900;step++){
                if(step===40) branch=spawnPrefabPart(app,prefab,"branch",undefined,tree,{appearance:"winter"}).root;
                const input=world.rawResource(SceneInput);
                input[511]=step%256;
                const bytes=input.slice();
                app.step();
                samples.push({input:bytes,bytes:world.snapshot(),hash:world.stateHash(),ids:[tree,branch]});
              }
              app.frame(0);
              return {samples,visible:!!presentationOf(app,branch,"leaves"),revision:presentationRevision(app)};
            };
          }));`,
    };
    for (const [path, body] of Object.entries(source)) await Bun.write(join(root, path), body);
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
            const { dir, problems, files, modules } = yield* build.stage(
              target,
              join(temp, target + "-" + art),
            );
            expect(problems).toEqual([]);
            expect(files.filter((f) => f.asset === "panel.glb" || f.asset === "panel.lod")).toEqual(
              [],
            );
            expect(modules.filter((path) => path.includes("/render-pixi/src/three/"))).toEqual([]);
            const { globals, loaded, gpu } = yield* Effect.promise(async () =>
              play(await Bun.file(join(dir, "game.js")).text(), name, dir),
            );
            expect(loaded.filter((name) => name === "art")).toEqual(["art"]);
            const { samples, visible, revision } = globals.replay() as {
              samples: Sample[];
              visible: boolean;
              revision?: string;
            };
            expect(visible).toBe(art);
            expect(Boolean(revision)).toBe(art);
            expect(samples.length).toBe(900);
            expect(loaded.some((file) => file.includes("panel."))).toBe(false);
            expect(
              gpu.shaders.some((source) => source.includes("uniform mat4 modelViewMatrix")),
            ).toBe(false);
            if (!baseline.length) baseline.push(...samples);
            else for (const [i, sample] of samples.entries()) expect(sample).toEqual(baseline[i]!);
          }
        }),
      ),
    );
  }
});

test("device-check uses the same code identity on disk and in a pinned web preview", async () => {
  const root = join(import.meta.dir, "../../../../examples/device-check");
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const docs = yield* (yield* host.service(BuildServiceKey)).generate();
        const original = yield* Effect.promise(() => hashCode(project, new Map(), docs.modules));
        const snapshot = yield* captureBuildInputs(root);
        const pinned = yield* snapshot.host.project.current;
        const copy = yield* (yield* snapshot.host.service(BuildServiceKey)).generate();
        const other = yield* Effect.promise(() => hashCode(pinned, new Map(), copy.modules));
        expect(other.hash).toBe(original.hash);
      }),
    ),
  );
});

test("opt-in mini-game device captures retain original costs, inputs and host identity", async () => {
  const root = join(temp, "device-capture");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "capture" }));
  await Bun.write(
    join(root, "src/main.ts"),
    main("2D", false, false, false).replace(
      "spawn(app);",
      `spawn(app);
 app.setStepper(()=>{app.step();return {steps:1,alpha:1}});
 globalThis.currentHash=()=>app.world.stateHash();
 `,
    ),
  );
  await Bun.write(
    join(root, "src/authoring.ts"),
    'import {ComponentRegistry} from "@takten/scene"; export const registry=new ComponentRegistry();',
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(join(root, "assets/egg.png"), PNG);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        const project = yield* host.project.current;
        const docs = yield* build.generate();
        const web = yield* Effect.promise(() => hashCode(project, new Map(), docs.modules));
        for (const [target, name] of [
          ["wechat", "wx"],
          ["douyin", "tt"],
        ] as const) {
          const { dir, problems } = yield* build.stage(target, join(temp, "capture-" + target), {
            deviceFrames: true,
          });
          const rejected = yield* Effect.flip(
            build.stage(target, join(temp, "release-" + target), {
              deviceFrames: true,
              release: true,
            }),
          );
          expect(String(rejected)).toContain("development mini-game");
          expect(problems).toEqual([]);
          yield* Effect.promise(async () => {
            const code = await Bun.file(join(dir, "game.js")).text();
            const plain = await play(code, name, dir);
            const { globals, advance } = await play(code, name, dir);
            const controls = globals.engineDevice;
            expect(controls).toBeDefined();
            controls.attach("battle");
            const run = (frame: () => void) => {
              const start = performance.now();
              for (let i = 0; i < 120; i++) frame();
              return performance.now() - start;
            };
            const plainMs = run(plain.advance);
            const capturedMs = run(advance);
            expect(globals.currentHash()).toBe(plain.globals.currentHash());
            console.log(target, { plainMs, capturedMs, hash: globals.currentHash() });
            const trace = decodeDeviceTrace(controls.stop());
            expect(trace.codeHash).toBe(web.hash);
            expect(trace.host).toBe(target);
            expect(trace.frames.length).toBe(120);
            expect(trace.revision).toBeDefined();
            expect(trace.frames.at(-1)!.step - trace.frames[0]!.step).toBe(119);
            expect(trace.frames[0]!.draws).toBeGreaterThan(0);
            expect(trace.replay).toBeDefined();
            expect(controls.reproduction()).toBe(trace.replay);
            advance();
            expect(controls.export()).toBe(controls.stop());
          });
        }
      }),
    ),
  );
});
