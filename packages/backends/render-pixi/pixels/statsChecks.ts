import { Camera2D } from "@takten/camera";
import { AmbientLight2D, LightOccluder2D, PointLight2D } from "@takten/light2d";
import { defineEffect, ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import {
  PostShader,
  shaderHandle,
  defineShader,
  Bloom,
  RenderTarget2D,
  targetTexture,
} from "@takten/render";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { Container, Graphics, Sprite as PixiSprite, Texture } from "pixi.js";

import { pixiParticles, type PixiRender } from "../src/index";
import { createOracle } from "./gpuOracle";
import { check } from "./report";
import { BACKEND, makeApp, type Scene, type SceneOptions } from "./scene";

/** Plays a scene for some frames and compares `stats` of each with the calls of that frame. */
async function compare(
  name: string,
  options: SceneOptions,
  setup: (s: Scene) => void | ((frame: number) => void),
) {
  const oracle = createOracle();
  const s = await makeApp(400, 300, options);
  const [watched, method] =
    BACKEND === "webgpu"
      ? [s.devices.at(-1) as GPUDevice, "createBuffer"]
      : [s.canvas.getContext("webgl2") as WebGL2RenderingContext, "drawElements"];
  const calls = () => (watched as unknown as Record<string, unknown>)[method];
  const before = calls();
  const stop = s.render.collectStats();
  const move = setup(s);
  await Effect.runPromise(s.assets.whenLoaded());
  const wrong: object[] = [];
  let last = {};
  for (let i = 0; i < 6; i++) {
    move?.(i);
    s.app.stepN(1);
    oracle.restart();
    s.app.frame(0);
    const expected = oracle.expected();
    const { drawn: _drawn, culled: _culled, ...got } = s.render.stats;
    last = got;
    if (JSON.stringify(got) !== JSON.stringify({ ...got, ...expected })) {
      wrong.push({ frame: i, got, expected });
    }
  }
  check(`stats are the calls of the GPU's API: ${name}`, wrong.length === 0, wrong[0] ?? last);
  stop();
  s.app.frame(0);
  check(
    `stats cost nothing after the last collector: ${name}`,
    calls() === before && Object.values(s.render.stats).every((v) => v === 0),
    {
      method,
      restored: calls() === before,
      nonzero: Object.entries(s.render.stats).flatMap(([key, value]) => (value === 0 ? [] : [key])),
      stats: s.render.stats,
    },
  );
  s.dispose();
  oracle.stop();
}

const movingSpritesAndMask = () =>
  compare("300 moving sprites and a mask", {}, (s) => {
    const sprites = Array.from({ length: 300 }, (_, i) =>
      s.sprite(i % 3 ? "white" : "quad", (i * 37) % 400, (i * 53) % 300, 16, 16),
    );
    (s.render as PixiRender).addSync(({ layers }) => {
      const masked = new Container();
      const mask = new Graphics().circle(0, 0, 40).fill(0xffffff);
      masked.addChild(new PixiSprite(Texture.WHITE), mask);
      masked.mask = mask;
      layers[1]?.addChild(masked);
      return { update() {}, dispose() {} };
    });
    return (frame) =>
      sprites.forEach((e, i) => s.world.setField(e, Transform2D, "x", (i * 37 + frame * 5) % 400));
  });

const particles = () =>
  compare("particles", { plugins: [particlesPlugin(), pixiParticles()] }, (s) => {
    s.sprite("quad", 200, 150, 64, 64);
    const effect = defineEffect({
      max: 200,
      lifetime: 2,
      loop: true,
      rate: 400,
      spread: Math.PI,
      speed: [20, 80],
    });
    const e = s.world.spawn();
    addTransform(s.world, e, { x: 200, y: 150 });
    s.world.add(e, ParticleEmitter, {
      effect: s.app.get(Particles).effects.inline(effect),
      layer: 1,
    });
  });

const lightsAndTargets = () =>
  compare("shadow lights, bloom and a render target, with MSAA", { antialias: true }, (s) => {
    s.render.setQuality("high");
    s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
    s.sprite("target:small", 350, 50, 64, 64, 1);
    const cam = s.world.spawn();
    addTransform(s.world, cam, { x: 200, y: 150 });
    s.world.add(cam, Camera2D, { order: -5 });
    const texture = targetTexture(s.assets, "small");
    s.world.add(cam, RenderTarget2D, { texture, width: 64, height: 64 });
    s.world.add(s.camera, Bloom);
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x202020 });
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: 100, y: 150 });
    s.world.add(lamp, PointLight2D, { range: 180, castShadows: true });
    const wall = s.world.spawn();
    addTransform(s.world, wall, { x: 260, y: 150 });
    s.world.add(wall, LightOccluder2D, {
      pointCount: 4,
      points: [-10, -30, 10, -30, 10, 30, -10, 30],
    });
    return (frame) => s.world.setField(lamp, Transform2D, "x", 100 + frame * 10);
  });

async function retainedTarget() {
  if (BACKEND !== "webgl2") return;
  const s = await makeApp(256, 256, { antialias: false });
  const gl = s.canvas.getContext("webgl2")!;
  const create = gl.createFramebuffer;
  const destroy = gl.deleteFramebuffer;
  let created = 0;
  const freed = new WeakSet<WebGLFramebuffer>();
  let released = 0;
  gl.createFramebuffer = function () {
    created++;
    return create.call(this);
  };
  gl.deleteFramebuffer = function (fbo) {
    if (fbo && !freed.has(fbo)) {
      released++;
      freed.add(fbo);
    }
    destroy.call(this, fbo);
  };
  const owners = new Set<string>();
  const stop = s.render.traceResources(({ owner }) => owners.add(owner));
  try {
    const { world, assets, render } = s;
    render.setQuality("low");
    const texture = targetTexture(assets, "steady");
    const shader = shaderHandle(
      assets,
      defineShader({
        name: "steady",
        uniforms: {},
        fragment: "vec4 effect(vec2 uv) { return source(uv).bgra; }",
        wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv).bgra; }",
      }),
    );
    const open = () => {
      const camera = world.spawn();
      addTransform(world, camera, { x: 1000, y: 1000 });
      world.add(camera, Camera2D, { layerMask: 1 });
      world.add(camera, RenderTarget2D, { texture, width: 256, height: 256 });
      world.add(camera, PostShader, { shader });
      const actors = [
        camera,
        s.sprite("white", 1000, 1000, 256, 256, 0, { tint: 0xff0000 }),
        s.sprite("target:steady", 128, 128, 256, 256, 1),
        s.sprite("target:steady", 80, 80, 64, 64, 3),
      ];
      return { camera, actors };
    };
    let { camera, actors } = open();
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    s.frame();
    const baseline = created - released;
    const initial = render.renderResources();
    created = released = 0;
    let writes = 0;
    for (let i = 0; i < 600; i++) {
      if (i === 599) render.requestFrameDiagnostic();
      s.frame();
      const view = render.renderResources().views.find((v) => v.view.destination === texture)!;
      writes = Math.max(writes, view.passes);
    }
    const report = render.consumeFrameDiagnostic()!;
    const readers = report.outputs?.[0]?.readers;
    check(
      `600 refreshed camera targets share framebuffers (${baseline} live, ${writes} writes, ${readers?.length} readers, ${[...owners]})`,
      created === 0 && released === 0 && writes === 2 && !!readers?.length,
      { baseline, created, released, writes, readers, owners: [...owners] },
    );
    if (new URLSearchParams(location.search).has("perf")) {
      const perf = performance as Performance & {
        measureUserAgentSpecificMemory?(): Promise<{ bytes: number }>;
        memory?: { usedJSHeapSize: number };
      };
      const collect = async () => {
        const memory = await perf.measureUserAgentSpecificMemory?.();
        return { page: memory?.bytes, js: perf.memory?.usedJSHeapSize };
      };
      let allocations = 0,
        removals = 0;
      let site: number | undefined;
      const detach = render.traceResources((event) => {
        if (event.owner !== "camera.output:" + texture) return;
        if (event.kind === "create") {
          allocations++;
          site ??= event.stackId;
        } else if (event.kind === "release") removals++;
      });
      try {
        for (let i = 0; i < 600; i++) {
          world.set(camera, RenderTarget2D, { width: i % 2 ? 256 : 128 });
          s.frame();
        }
      } finally {
        detach();
      }
      check(
        "600 recreated named outputs balance with an allocation site",
        allocations === 600 &&
          removals === 600 &&
          site !== undefined &&
          !!render.resolveResourceStack(site),
        { allocations, removals, site },
      );
      const cycle = () => {
        for (const actor of actors) world.destroyImmediate(actor);
        s.frame();
        ({ camera, actors } = open());
        s.frame();
      };
      cycle();
      for (let i = 0; i < 62; i++) s.frame();
      const before = await collect();
      const first = render.renderResources();
      await fetch("/running", { method: "POST", body: "camera scene lifetime" });
      for (let i = 0; i < 50; i++) cycle();
      for (let i = 0; i < 62; i++) s.frame();
      const after = await collect();
      const last = render.renderResources();
      check(
        "50 same-page scene cycles return to warmed live counts " +
          JSON.stringify({
            before,
            after,
            targets: last.targets.live,
            framebuffers: last.framebuffers.live,
          }),
        first.framebuffers.live === last.framebuffers.live &&
          first.targets.live === last.targets.live,
        { before, after, first, last },
      );
    }
    for (let i = 0; i < 50; i++) {
      world.set(camera, RenderTarget2D, { width: 128 });
      s.frame();
      world.set(camera, RenderTarget2D, { width: 256 });
      s.frame();
    }
    for (let i = 0; i < 62; i++) s.frame();
    check(
      "resize cycles return to warmed framebuffers",
      created === released &&
        render.renderResources().framebuffers.live === initial.framebuffers.live &&
        render.renderResources().targets.live === initial.targets.live,
      { created, released },
    );
  } finally {
    stop();
    s.dispose();
    check(
      "all traced framebuffers retire on teardown",
      s.render.renderResources().framebuffers.live === 0,
      s.render.renderResources().framebuffers,
    );
    gl.createFramebuffer = create;
    gl.deleteFramebuffer = destroy;
  }
}

export const STATS_SUITES: Record<string, () => Promise<unknown>> = {
  "stats-retained-target": retainedTarget,
  "stats-sprites": movingSpritesAndMask,
  "stats-particles": particles,
  "stats-lights": lightsAndTargets,
};
