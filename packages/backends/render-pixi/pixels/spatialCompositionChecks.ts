import { Camera2D, Camera3D } from "@takten/camera";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { ColorAdjust } from "@takten/render";
import { setText, Text2D, textPlugin } from "@takten/text";
import { addTransform, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { Group, Mesh, MeshBasicMaterial, PlaneGeometry } from "three";
import { pixiText, type PixiRender } from "../src/index";
import { textPlatform } from "./checks";

import { check, close } from "./report";
import { BACKEND, makeApp } from "./scene";

async function composition() {
  const s = await makeApp(128, 64, { graphics3D: true, dpr: 2 });
  const { world, render } = s;
  try {
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, {
      projection: "orthographic",
      height: 2,
      viewportX: 0.5,
      viewportWidth: 0.5,
      order: 1,
      clearColor: 0x303030,
    });
    const box = world.spawn();
    addTransform3D(world, box, {});
    world.add(box, Primitive3D, { kind: "box" });
    world.add(box, Surface3D, { kind: "basic", color: 0x00ff00 });
    s.sprite("white", 64, 32, 128, 64, 0, { tint: 0xff0000 });
    s.sprite("white", 64, 8, 16, 8, 3, { tint: 0x0000ff, alpha: 0.5 });
    await Effect.runPromise(s.assets.whenLoaded());
    const scopes: string[] = [];
    for (const postScope of ["per-view", "screen"] as const) {
      render.addFeature({
        id: "composition-" + postScope,
        hook: "afterUI",
        postScope,
        isActive: () => true,
        record(builder, ctx) {
          builder.declarePass({
            name: "composition-" + postScope,
            reads: [ctx.outputTarget],
            writes: [ctx.outputTarget],
            execute() {
              scopes.push(postScope === "screen" ? postScope : ctx.view.kind);
            },
          });
        },
      });
    }
    s.frame();
    const first = await s.pixels();
    const pixels = [
      first.at(32, 32),
      first.at(96, 32),
      first.at(70, 32),
      first.at(60, 8),
      first.at(68, 8),
    ];
    check(
      "a clipped spatial inset receives a single screen HUD across both views",
      close(pixels, [
        [255, 0, 0],
        [0, 255, 0],
        [48, 48, 48],
        [127, 0, 128],
        [24, 24, 152],
      ]),
      pixels,
    );
    check(
      "each view runs after UI, followed by the screen pass",
      scopes.join(",") === "2d,3d,screen,2d,3d,screen",
      scopes,
    );
    world.add(camera, ColorAdjust, { saturation: 0 });
    s.frame();
    const post = await s.pixels();
    const grey = post.at(96, 32);
    const neighbor = post.at(32, 32);
    check(
      "spatial camera color adjustment stops at its viewport",
      grey[0]! > 20 &&
        Math.max(...grey) - Math.min(...grey) <= 2 &&
        close([neighbor], [[255, 0, 0]]),
      { grey, neighbor },
    );
    world.set(s.camera, Camera2D, { order: 2, viewportWidth: 0.75 });
    world.set(camera, Camera3D, { viewportX: 0, viewportWidth: 1 });
    world.remove(camera, ColorAdjust);
    s.frame();
    const reverse = await s.pixels();
    const back = [reverse.at(64, 32), reverse.at(112, 32)];
    check(
      "a later planar camera covers the spatial world only inside its view",
      close(back, [
        [255, 0, 0],
        [48, 48, 48],
      ]),
      back,
    );
  } finally {
    s.dispose();
  }
}

async function changingHud() {
  const s = await makeApp(96, 64, {
    graphics3D: true,
    plugins: [textPlugin({ platform: textPlatform }), pixiText()],
  });
  const { world } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { clearColor: 0 });
    const label = world.spawn();
    addTransform(world, label, { x: 48, y: 32 });
    world.add(label, Text2D, { layer: 3, size: 32, color: 0xffffff });
    const counts = [];
    for (const text of ["1", "34"]) {
      setText(world, label, text);
      s.frame();
      const pixels = (await s.pixels()).all();
      counts.push(pixels.filter((v, i) => i % 4 === 0 && v > 128).length);
    }
    check(
      "a spatial-only camera uploads new HUD glyphs",
      counts[0]! > 0 && counts[1]! > counts[0]!,
      counts,
    );
  } finally {
    s.dispose();
  }
}

async function preparation() {
  const s = await makeApp(96, 64, { graphics3D: true });
  const { world, render } = s;
  const helper = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ color: 0xff0000 }));
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, {
      projection: "orthographic",
      height: 2,
      layerMask: 1,
      clearColor: 0x112233,
    });
    const actor = world.spawn();
    addTransform3D(world, actor, {});
    world.add(actor, Primitive3D, { kind: "box" });
    world.add(actor, Surface3D, { kind: "basic", color: 0x3399cc });
    const masked = world.spawn();
    addTransform3D(world, masked);
    world.add(masked, Primitive3D, { kind: "plane", layer: 1 });
    world.add(masked, Surface3D, { kind: "basic", alphaMode: "mask", alphaCutoff: 0.5 });
    const progress: number[] = [];
    const prepare = () => Effect.runPromise(render.prepare((n) => progress.push(n)));
    if (BACKEND === "webgl2") {
      const gl = s.canvas.getContext("webgl2")!;
      const link = gl.linkProgram;
      const use = gl.useProgram;
      const linked = new Set<WebGLProgram>();
      const used = new Set<WebGLProgram>();
      gl.linkProgram = (program) => {
        link.call(gl, program);
        if (
          gl
            .getAttachedShaders(program)
            ?.some((shader) =>
              gl.getShaderSource(shader)?.includes("#define SHADER_TYPE MeshBasicMaterial"),
            )
        )
          linked.add(program);
      };
      gl.useProgram = (program) => {
        use.call(gl, program);
        if (program && linked.has(program)) used.add(program);
      };
      try {
        await prepare();
        check(
          "preparation links only the visible box and skips the other layer's masked program",
          linked.size === 1 && used.size === 1,
          { linked: linked.size, used: used.size },
        );
      } finally {
        gl.linkProgram = link;
        gl.useProgram = use;
      }
    } else await prepare();
    const before = await Effect.runPromiseExit(render.screenshot());
    check(
      "preparation warms the camera and ID variants before publishing a frame",
      progress.some((n) => n > 0.5 && n < 1) &&
        progress.at(-1) === 1 &&
        progress.every((n, i) => !i || n >= progress[i - 1]!) &&
        before._tag === "Failure",
      progress,
    );
    let attached = 0,
      detached = 0;
    const rig = new Group();
    rig.add(helper);
    const unused = new Group();
    unused.visible = false;
    let hiddenUpdates = 0;
    const update = unused.updateMatrixWorld;
    unused.updateMatrixWorld = function (force) {
      hiddenUpdates++;
      update.call(this, force);
    };
    (render as PixiRender).setSpatialOverlay((scene) => {
      attached++;
      rig.position.z = attached * 0.25;
      helper.position.z = attached * 0.5;
      scene.add(rig, unused);
      return () => {
        detached++;
        rig.removeFromParent();
        unused.removeFromParent();
      };
    });
    const probe = helper.clone();
    probe.position.z = 1.5;
    const unsubscribe = (render as PixiRender).addSpatialOverlay((scene) => {
      scene.add(probe);
      return () => probe.removeFromParent();
    });
    s.frame();
    const pixel = (await s.pixels()).at(48, 32);
    check(
      "capture omits editor helpers and removes them after the viewport draw",
      attached === 1 &&
        detached === 1 &&
        !rig.parent &&
        helper.matrixWorld.elements[14] === 0.75 &&
        !probe.parent &&
        close([pixel], [[51, 153, 204]]),
      { attached, detached, pixel },
    );
    async function checkPick() {
      const view = render.views[0];
      if (view?.kind !== "3d" || render.spatial.kind !== "rendered")
        throw new Error("missing spatial camera");
      const hit = await render.spatial.pick(view, 48, 32);
      check(
        "inspection preserves the gameplay camera and surface pick",
        view.camera === camera && hit.kind === "hit" && hit.world === world && hit.entity === actor,
        hit.kind,
      );
    }
    await checkPick();
    const hash = world.stateHash();
    unsubscribe();
    s.app.frame(0);
    await checkPick();
    check(
      "removing an inspector preserves other overlays and simulation state",
      attached === 2 && detached === 2 && hash === world.stateHash(),
      { attached, detached },
    );
    check(
      "a reattached overlay updates its descendants while hidden roots stay idle",
      helper.matrixWorld.elements[14] === 1.5 && !unused.parent && !hiddenUpdates,
      { z: helper.matrixWorld.elements[14], hiddenUpdates },
    );
    s.app.stepN(1);
    const advanced = await Effect.runPromiseExit(render.screenshot());
    check(
      "an undrawn step cannot reuse an earlier capture",
      advanced._tag === "Failure",
      advanced._tag,
    );
    if (BACKEND === "webgl2") {
      const gl = s.canvas.getContext("webgl2")!;
      await s.loseGpu();
      const parameter = gl.getProgramParameter;
      let recovery: Promise<void> | undefined;
      gl.getProgramParameter = (program, key) => {
        if (key === gl.LINK_STATUS) recovery ??= s.loseGpu();
        return parameter.call(gl, program, key);
      };
      try {
        await Effect.runPromise(render.prepare());
        if (!recovery) throw new Error("no shader linked during preparation");
      } finally {
        gl.getProgramParameter = parameter;
        await recovery;
      }
      await Effect.runPromise(render.prepare());
      s.frame();
      const error = gl.getError();
      check(
        "a context lost mid-warmup prepares and draws again after restoration",
        error === gl.NO_ERROR && close([(await s.pixels()).at(48, 32)], [[51, 153, 204]]),
        error,
      );
    }
  } finally {
    helper.geometry.dispose();
    helper.material.dispose();
    s.dispose();
  }
}

async function failedShader() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const actor = world.spawn();
    addTransform3D(world, actor, {});
    world.add(actor, Primitive3D, { kind: "box" });
    world.add(actor, Surface3D, { kind: "basic", color: 0x3399cc });
    s.frame();
    const before = (await s.pixels()).all();
    const gl = s.canvas.getContext("webgl2")!;
    const original = gl.shaderSource;
    gl.shaderSource = function (shader, source) {
      if (
        source.includes("#define SHADER_TYPE MeshStandardMaterial") &&
        gl.getShaderParameter(shader, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER
      ) {
        source += "\n#error invalid_spatial_fragment\n";
      }
      original.call(gl, shader, source);
    };
    const progress: number[] = [];
    const log = ringSink();
    configureLogging({ level: "warning", sinks: [log] });
    try {
      world.set(actor, Surface3D, { kind: "standard" });
      const error = await Effect.runPromise(Effect.flip(render.prepare((n) => progress.push(n))));
      check(
        "a rejected shader identifies its backend, camera and pass before publication",
        error.detail.includes("webgl2") &&
          error.detail.includes(`camera ${camera} world3D`) &&
          error.detail.includes("invalid_spatial_fragment") &&
          progress.at(-1)! < 1 &&
          log
            .records()
            .some((r) => r.properties.camera === camera && r.properties.backend === "webgl2"),
        error.detail,
      );
    } finally {
      configureLogging({ level: "warning" });
      gl.shaderSource = original;
      world.set(actor, Surface3D, { kind: "basic" });
    }
    s.frame();
    const after = await s.pixels();
    const pixel = after.at(32, 32);
    const bytes = after.all();
    const error = gl.getError();
    check(
      "the previous material remains usable after a failed preparation",
      before.every((n, i) => n === bytes[i]) &&
        close([pixel], [[51, 153, 204]]) &&
        error === gl.NO_ERROR,
      { pixel, error },
    );
  } finally {
    s.dispose();
  }
}

export const SPATIAL_COMPOSITION_SUITES = {
  "spatial-composition": composition,
  "spatial-hud": changingHud,
  "spatial-startup": async () => (await import("./spatialStartup")).startup(),
  "spatial-preparation": preparation,
  ...(BACKEND === "webgl2" && { "spatial-preparation-failure": failedShader }),
};
