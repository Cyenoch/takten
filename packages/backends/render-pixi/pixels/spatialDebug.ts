import { Camera2D, Camera3D } from "@takten/camera";
import { Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { Render, renderDebugModes, type RenderDebugMode } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { measuredFrame } from "./gpuWork";
import { check, shots } from "./report";
import { makeApp } from "./scene";

export async function spatialDebug() {
  let debugView: RenderDebugMode = "none";
  const s = await makeApp(128, 96, {
    graphics3D: true,
    plugins: [
      {
        name: "debug-views",
        build(builder) {
          builder.presentationFrame("select-debug-view", (app) => () => {
            const render = app.get(Render);
            render.setViews(
              render.views.map((view) => (view.kind === "3d" ? { ...view, debugView } : view)),
            );
          });
        },
      },
    ],
  });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, near: 0.1, far: 10 });
    const light = world.spawn();
    addTransform3D(world, light, { z: 2 });
    world.add(light, Light3D, { kind: "point", intensity: 5 });
    const box = world.spawn();
    addTransform3D(world, box, { y: 0.35 });
    world.add(box, Primitive3D, { kind: "sphere" });
    world.add(box, Surface3D, {
      kind: "standard",
      color: 0xe46d38,
      metalness: 0.25,
      roughness: 0.65,
    });
    s.frame();
    const base = await s.pixels("display");
    const selected = render.views[0]!;
    if (render.spatial.kind !== "rendered" || !render.spatial.warmupView || selected.kind !== "3d")
      throw new Error("Missing spatial warmup");
    const hash = world.stateHash();
    const warmed = await Effect.runPromise(render.spatial.warmupView(selected));
    check(
      "scoped warmup compiles the selected camera without advancing simulation",
      warmed.materials > 0 && warmed.durationMs >= 0 && world.stateHash() === hash,
      warmed,
    );
    const settleView = async () => {
      for (let i = 0; i < 60 && render.pending; i++) {
        await new Promise(requestAnimationFrame);
        s.app.frame(0);
      }
    };
    for (const mode of renderDebugModes) {
      debugView = mode;
      const handle = render.requestFrameDiagnostic();
      s.app.frame(0);
      const report = handle.consume()!;
      handle.cancel();
      await settleView();
      const image = await s.pixels("display");
      const center = image.at(64, 31);
      shots["debug-" + mode] = image.png;
      const expected =
        mode === "none"
          ? image.png === base.png && report.spatial?.views[0]?.targetBytes?.surface === 0
          : mode === "roughness"
            ? Math.abs(center[0]! - 166) < 4
            : mode === "metalness"
              ? Math.abs(center[0]! - 64) < 4
              : mode === "normal"
                ? center[2]! > 240
                : mode === "linearDepth"
                  ? Math.abs(center[0]! - 62) < 4
                  : image.png !== base.png;
      const below = image.at(64, 65);
      const upright =
        mode === "ssr" ||
        mode === "ssil" ||
        mode === "wireframe" ||
        (center.some((value) => value > 0) && below.every((value) => value === 0));
      check("debug view " + mode, !render.pending && expected && upright, { center, below, mode });
    }
    debugView = "none";
    s.app.frame(0);
    const restored = await s.pixels("display");
    check("debug views restore production pixels", restored.png === base.png, restored.at(64, 48));

    // The first measured frame must backfill a target allocated outside collection.
    const quality = render.requestedQuality;
    render.setQuality("low");
    debugView = "albedo";
    s.app.frame(0);
    const allocations = new Map<number, number>();
    const stop = render.traceResources(({ owner, id, kind, bytes }) => {
      if (owner !== "spatial.view.debug") return;
      if (kind === "create") allocations.set(id, bytes);
      if (kind === "release" || kind === "loss") allocations.delete(id);
    });
    try {
      const measure = (mode: RenderDebugMode) => {
        debugView = mode;
        const request = render.requestFrameDiagnostic();
        s.app.frame(0);
        const report = request.consume()!;
        request.cancel();
        if (report.resources!.views[0]!.hdr) throw new Error("Expected a low-tier LDR target");
        return report.resources!.targets;
      };
      const first = measure("albedo");
      const original = [...allocations.values()];
      const same = measure("albedo");
      const reference = measure("normal");
      check(
        "late capture accounts for one debug attachment and releases it on mode change",
        original.length === 1 &&
          original[0] === 128 * 96 * 8 &&
          first.created === same.created &&
          same.live === reference.live + 1 &&
          same.estimatedBytes - reference.estimatedBytes === original[0] &&
          allocations.size === 0,
        { original, first, same, reference },
      );
      measure("wireframe");
      world.setField(camera, Camera3D, "viewportWidth", 0.5);
      measure("wireframe");
      const resized = [...allocations.values()];
      world.setField(camera, Camera3D, "viewportWidth", 1);
      const count = measure("overdraw");
      const bytes = [...allocations.values()];
      const overdrawBytes = 128 * 96 * (render.backend === "webgl2" ? 1 : 4);
      const previous = [...allocations.keys()];
      const before = (await s.pixels("display")).png;
      const generation = render.deviceGeneration;
      const timing = render.gpuTimingSupported;
      await s.loseGpu();
      s.app.frame(0);
      await settleView();
      const after = (await s.pixels("display")).png;
      check(
        "device replacement drops the old scratch target and backfills the new generation",
        !render.pending &&
          render.deviceGeneration > generation &&
          timing === render.gpuTimingSupported &&
          previous.every((id) => !allocations.has(id)) &&
          allocations.size === 1 &&
          [...allocations.values()][0] === overdrawBytes &&
          before === after,
        {
          generation,
          current: render.deviceGeneration,
          previous,
          currentTargets: [...allocations],
        },
      );
      measure("none");
      check(
        "debug attachments follow view size and retire on return to production",
        resized.length === 1 &&
          resized[0] === 64 * 96 * 4 &&
          bytes.length === 1 &&
          bytes[0] === overdrawBytes &&
          count.estimatedBytes === reference.estimatedBytes + overdrawBytes &&
          allocations.size === 0,
        { resized, bytes, count, reference },
      );
    } finally {
      stop();
      render.setQuality(quality);
    }

    // Correct a predicted pose at different rollback depths, then compare the displayed frame.
    const checkpoints = [];
    for (let i = 0; i <= 10; i++) {
      world.setField(box, Transform3D, "x", i / 32);
      s.frame();
      checkpoints.push(world.snapshot());
    }
    const confirmed = await s.pixels("display");
    const confirmedHash = world.stateHash();
    for (const depth of [0, 1, 10]) {
      world.setField(box, Transform3D, "x", -0.5);
      s.frame();
      const predicted = await s.pixels("display");
      world.restore(checkpoints[10 - depth]!);
      for (let i = 11 - depth; i <= 10; i++) {
        world.setField(box, Transform3D, "x", i / 32);
        s.app.step();
      }
      s.app.frame(0);
      const replay = await s.pixels("display");
      check(
        depth + "-step correction restores uninstrumented pixels and state",
        predicted.png !== confirmed.png &&
          replay.png === confirmed.png &&
          world.stateHash() === confirmedHash,
        {
          depth,
          confirmedHash,
          replayHash: world.stateHash(),
          pixels: replay.png === confirmed.png,
        },
      );
    }
    world.destroyImmediate(box);
    world.destroyImmediate(light);
    render.setQuality("medium");
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 2 });
    world.add(sun, Light3D, {
      kind: "directional",
      castShadow: true,
      shadowCascades: 4,
      shadowFar: 2,
      shadowSplitLambda: 0,
    });
    const plane = world.spawn();
    addTransform3D(world, plane);
    world.add(plane, Primitive3D, { kind: "plane", castShadow: true });
    world.add(plane, Surface3D, { kind: "basic", color: 0 });
    debugView = "shadowCascades";
    const sample = render.requestFrameDiagnostic(undefined, {});
    s.frame();
    const far = (await s.pixels("display")).at(64, 48);
    const diagnostic = await measuredFrame(render, sample);
    const lighting = diagnostic.spatial!.views[0]!.lighting!;
    const shadowTime = diagnostic.passes.find((pass) => pass.gpuTimings?.shadowAtlas !== undefined)
      ?.gpuTimings?.shadowAtlas;
    check(
      "the last of two cascades stays yellow and shares the atlas timing with the lighting report",
      lighting.shadows[0]?.faces === 2 &&
        far[0]! > 150 &&
        far[1]! > 150 &&
        far[2]! < 8 &&
        shadowTime === lighting.cost.shadowGpuMs &&
        render.gpuTimingSupported === diagnostic.spatial!.caps!.timestampQuery &&
        (render.gpuTimingSupported
          ? shadowTime !== undefined && shadowTime >= 0 && shadowTime <= diagnostic.gpuMs!
          : diagnostic.gpuUnavailable === "unsupported" && shadowTime === undefined),
      {
        far,
        shadows: lighting.shadows,
        shadowTime,
        cost: lighting.cost,
        unavailable: diagnostic.gpuUnavailable,
      },
    );
    world.setField(plane, Transform3D, "z", 2.5);
    s.frame();
    const near = (await s.pixels("display")).at(64, 48);
    check("the first cascade remains green", near[0]! < 8 && near[1]! > 150 && near[2]! < 8, near);
    debugView = "overdraw";
    for (let i = 1; i <= 16; i++) {
      const layer = world.spawn();
      addTransform3D(world, layer);
      world.add(layer, Primitive3D, { kind: "plane" });
      if (i < 15) continue;
      s.frame();
      const color = (await s.pixels("display")).at(64, 48);
      check(
        i + 1 + " layers stay distinct in the byte overdraw buffer",
        color[0]! > 245 && color[1]! < 8 && (i === 15 ? color[2]! < 8 : color[2]! > 245),
        color,
      );
    }
  } finally {
    s.dispose();
  }
}
