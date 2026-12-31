import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { Render, RenderTarget2D, targetTexture, type RenderDebugMode } from "@takten/render";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { measuredFrame } from "./gpuWork";
import { check, shots } from "./report";
import { makeApp } from "./scene";

export async function spatialIndirect() {
  const width = 193,
    height = 129;
  const policy = { enabled: true, radius: 2.5, thickness: 0.22, intensity: 1 };
  let inspect: RenderDebugMode = "none";
  let selections = 0;
  let reflect = false;
  const s = await makeApp(width, height, {
    graphics3D: true,
    ssr: () => reflect && {},
    ssil: (view, destination) => {
      selections++;
      return view.camera === camera && destination === undefined && policy;
    },
    plugins: [
      {
        name: "inspect-indirect",
        build(builder) {
          builder.presentationFrame("inspect-indirect", (app) => () => {
            if (inspect === "none") return;
            const render = app.get(Render);
            render.setViews(
              render.views.map((view) =>
                view.kind === "3d" ? { ...view, debugView: inspect } : view,
              ),
            );
          });
        },
      },
    ],
  });
  const { app, world, render } = s;
  const live = new Map<number, number>();
  const albedo = new Map<number, number>();
  const stop = render.traceResources(({ kind, owner, bytes, id }) => {
    const images =
      owner === "spatial.view.surface.albedo"
        ? albedo
        : owner.startsWith("spatial.view.ssil")
          ? live
          : undefined;
    if (!images) return;
    if (kind === "create") images.set(id, bytes);
    if (kind === "release" || kind === "loss") images.delete(id);
  });
  const camera = world.spawn();
  try {
    world.remove(s.camera, Camera2D);
    const pitch = -Math.atan(0.5) / 2;
    addTransform3D(world, camera, { y: 2.5, z: 5, qx: Math.sin(pitch), qw: Math.cos(pitch) });
    world.add(camera, Camera3D, { far: 50 });
    world.add(camera, Environment3D, { toneMapping: "linear" });
    const floor = world.spawn();
    addTransform3D(world, floor, { qx: -Math.SQRT1_2, qw: Math.SQRT1_2, scaleX: 15, scaleY: 15 });
    world.add(floor, Primitive3D, { kind: "plane" });
    world.add(floor, Surface3D, { color: 0xffffff, roughness: 1 });
    const wall = world.spawn();
    addTransform3D(world, wall, { y: 1, scaleX: 4, scaleY: 2 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, { color: 0xff0000 });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 3 });
    world.add(sun, Light3D, { kind: "directional", intensity: Math.PI, color: 0xff0000 });
    const draw = async (name: string) => {
      const handle = render.requestFrameDiagnostic();
      app.frame(0);
      const report = handle.consume()!;
      handle.cancel();
      const image = await s.pixels("display");
      shots["ssil-" + name] = image.png;
      return {
        image,
        near: image.at(96, 71),
        far: image.at(96, 123),
        wall: image.at(96, 48),
        stats: report.resources!.views[0]!,
        bytes: report.spatial!.views[0]!.targetBytes,
        programs: report.stats.programsCompiled,
      };
    };
    render.setQuality("high");
    await Effect.runPromise(render.prepare("startup"));
    const on = await draw("on");
    const allocated = [...live.values()];
    const diffuse = [...albedo.values()];
    const before = selections;
    policy.enabled = false;
    const capture = await s.pixels();
    check(
      "a screenshot reuses the displayed single-frame bounce without consulting a changed selector",
      before === selections && on.image.png === capture.png,
      { before, selections, pixel: capture.at(96, 71) },
    );
    const off = await draw("off");
    const retired = live.size + albedo.size;
    check(
      "a sunlit red wall illuminates the adjacent white floor without tinting the far field",
      on.near[0]! > off.near[0]! + 20 &&
        on.near[1] === off.near[1] &&
        on.near[2] === off.near[2] &&
        on.far.join() === off.far.join() &&
        on.wall.join() === off.wall.join() &&
        on.wall[0]! > 180,
      { near: on.near, off: off.near, far: on.far, wall: on.wall },
    );
    policy.enabled = true;
    const restored = await draw("restored");
    check(
      "switching SSIL off retires both half-resolution targets and the only opaque capture",
      on.stats.opaqueCopies === 1 &&
        off.stats.opaqueCopies === 0 &&
        on.bytes?.ssil === 97 * 65 * 16 &&
        off.bytes?.ssil === 0 &&
        off.bytes.surface === 0 &&
        allocated.length === 2 &&
        allocated.every((bytes) => bytes === 97 * 65 * 8) &&
        retired === 0 &&
        live.size === 2 &&
        diffuse.length === 1 &&
        diffuse[0] === width * height * 4 &&
        albedo.size === 1 &&
        restored.image.png === on.image.png &&
        on.programs === 0,
      {
        allocated,
        diffuse,
        retired,
        on: on.bytes,
        off: off.bytes,
        copies: on.stats.opaqueCopies,
        programs: on.programs,
      },
    );
    policy.intensity = 0;
    const zero = await draw("zero");
    check(
      "zero intensity retires the diffuse prepass, both SSIL images and the opaque capture",
      zero.image.png === off.image.png &&
        zero.stats.opaqueCopies === 0 &&
        zero.bytes?.ssil === 0 &&
        zero.bytes.surface === 0 &&
        !live.size &&
        !albedo.size,
      { bytes: zero.bytes, copies: zero.stats.opaqueCopies, live: live.size, albedo: albedo.size },
    );
    policy.intensity = 1;
    const sample = render.requestFrameDiagnostic();
    app.frame(0);
    const onlyIndirect = await measuredFrame(render, sample);
    const stage = onlyIndirect.passes.find(
      (pass) => pass.gpuTimings?.gtaoSsil !== undefined,
    )?.gpuTimings;
    check(
      "the SSIL stage can be measured independently of ambient occlusion",
      onlyIndirect.spatial!.caps!.timestampQuery
        ? stage?.opaque !== undefined && stage.depthNormalPrepass !== undefined
        : onlyIndirect.gpuUnavailable === "unsupported" && !stage,
      { stage, unavailable: onlyIndirect.gpuUnavailable },
    );
    reflect = true;
    world.setField(camera, Environment3D, "aoStrength", 0.9);
    const simultaneous = await draw("combined");
    const handle = render.requestFrameDiagnostic();
    app.frame(0);
    const report = await measuredFrame(render, handle);
    const timed = report.passes.find((pass) => pass.gpuTimings?.gtaoSsil !== undefined)?.gpuTimings;
    check(
      "GTAO, SSIL and SSR share the prepass and a single filtered capture with measurable GPU stages",
      simultaneous.stats.opaqueCopies === 1 &&
        simultaneous.bytes!.surface > on.bytes!.surface &&
        simultaneous.bytes!.ssil === on.bytes!.ssil &&
        simultaneous.bytes!.ssr > 0 &&
        simultaneous.bytes!.pyramid > 0 &&
        simultaneous.near[0]! > 20 &&
        (report.spatial!.caps!.timestampQuery
          ? timed?.depthNormalPrepass !== undefined && timed.hizSsr !== undefined
          : report.gpuUnavailable === "unsupported" && !timed),
      {
        near: simultaneous.near,
        bytes: simultaneous.bytes,
        copies: simultaneous.stats.opaqueCopies,
        timing: timed,
        unavailable: report.gpuUnavailable,
      },
    );
    reflect = false;
    world.setField(camera, Environment3D, "aoStrength", 0);
    world.setField(sun, Light3D, "intensity", 0);
    const dark = await draw("dark");
    check(
      "turning the light off leaves no previous-frame radiance",
      dark.near.every((v) => v === 0),
      dark.near,
    );
    world.setField(sun, Light3D, "intensity", Math.PI);
    world.setField(sun, Light3D, "color", 0xffffff);
    const white = await draw("white-sun");
    check(
      "white sunlight bounces the wall's red diffuse color and much weaker neutral highlight",
      white.wall[0]! > 200 &&
        white.wall[1]! > 0 &&
        white.near[0]! > 20 &&
        white.near[0]! > 10 * white.near[1]! &&
        white.near[1] === white.near[2],
      { near: white.near, wall: white.wall },
    );
    world.setField(wall, Surface3D, "color", 0x0000ff);
    const blue = await draw("blue");
    check(
      "bounce follows an edited wall color in the same frame",
      blue.near[2]! > 20 && blue.near[0]! < 6,
      blue.near,
    );
    world.setField(wall, Surface3D, "color", 0xff0000);
    const pillar = world.spawn();
    addTransform3D(world, pillar, { y: 0.24, z: 0.32, scaleX: 0.12, scaleY: 0.48, scaleZ: 0.06 });
    world.add(pillar, Primitive3D, { kind: "box" });
    world.add(pillar, Surface3D, { kind: "basic", color: 0 });
    const thin = await draw("pillar");
    const column = thin.image.at(96, 64);
    check(
      "a thin foreground pillar leaves visible sectors of the wall behind it",
      thin.near[0]! > 12 &&
        thin.near[1]! < 5 &&
        column.every((v) => v === 0) &&
        thin.near[0]! < white.near[0]!,
      { near: thin.near, pillar: column, open: white.near },
    );
    world.set(pillar, Transform3D, { y: 0.68, z: 0.6, scaleX: 4, scaleY: 0.3 });
    const railing = await draw("rail");
    policy.thickness = 2;
    const thick = await draw("rail-thick");
    world.setField(pillar, Primitive3D, "visible", false);
    const thickOpen = await draw("thick-open");
    world.setField(pillar, Primitive3D, "visible", true);
    policy.thickness = 0.22;
    // Thickness also changes the donor's angular coverage. Compare to each unobstructed wall.
    check(
      "thickening the horizontal rail blocks more of the background",
      railing.near[0]! > thick.near[0]! &&
        white.near[0]! - railing.near[0]! + 8 < thickOpen.near[0]! - thick.near[0]!,
      { near: railing.near, thick: thick.near, open: white.near, thickOpen: thickOpen.near },
    );
    world.set(pillar, Transform3D, { y: 1.1, z: 2, scaleX: 0.5, scaleY: 1.5 });
    world.set(pillar, Surface3D, { kind: "standard", color: 0x808080 });
    const edge = await draw("edge");
    const lit = edge.image.all();
    policy.enabled = false;
    const edgeOff = await draw("edge-off");
    const plain = edgeOff.image.all();
    let leak = 0,
      pixels = 0;
    for (let y = 65; y < 82; y++) {
      for (let x = 78; x < 114; x++) {
        const i = 4 * (y * width + x);
        if (plain[i + 1]! < 100 || plain[i + 1]! > 160) continue;
        pixels++;
        leak = Math.max(leak, Math.abs(lit[i]! - plain[i]!));
      }
    }
    check(
      "bilateral reconstruction rejects floor bounce across the foreground depth edge",
      pixels > 100 && leak === 0,
      { pixels, leak },
    );
    world.setField(pillar, Primitive3D, "visible", false);
    world.setField(floor, Surface3D, "metalness", 1);
    policy.enabled = true;
    const metal = await draw("metal");
    world.setField(floor, Surface3D, "kind", "basic");
    world.setField(floor, Surface3D, "color", 0x202020);
    const unlit = await draw("unlit");
    check(
      "conductors and unlit surfaces receive no diffuse bounce",
      metal.near[0] === 0 && unlit.near[0] === unlit.far[0],
      { metal: metal.near, unlit: unlit.near },
    );
    world.set(floor, Surface3D, { kind: "standard", metalness: 0, color: 0xffffff });
    policy.intensity = 0.25;
    const dim = await draw("dim");
    policy.intensity = 1;
    policy.radius = 0.075;
    const close = await draw("close");
    check(
      "radius limits the hit distance and intensity scales the admitted daylight",
      dim.near[0]! < white.near[0]! - 10 && dim.near[0]! > 10 && close.near[0] === 0,
      { original: white.near, dim: dim.near, close: close.near },
    );
    policy.radius = 2.5;
    const debug = async (mode: RenderDebugMode, label: string = mode) => {
      inspect = mode;
      app.frame(0);
      for (let i = 0; i < 60 && render.pending; i++) {
        await new Promise(requestAnimationFrame);
        app.frame(0);
      }
      return draw("debug-" + label);
    };
    const indirect = await debug("ssil");
    policy.intensity = 0.25;
    const reducedSignal = await debug("ssil", "ssil-dim");
    check(
      "the SSIL inspector reads this camera's filtered linear radiance",
      indirect.near[0]! > 4 &&
        reducedSignal.near[0]! < indirect.near[0]! / 2 &&
        indirect.wall[0]! < 3,
      { indirect: indirect.near, reduced: reducedSignal.near, wall: indirect.wall },
    );
    policy.enabled = false;
    policy.intensity = 1;
    const bent = await debug("aoBentNormal");
    const openDirection = bent.image.at(96, 67);
    const normal = await debug("normal");
    const surfaceDirection = normal.image.at(96, 67);
    check(
      "the bent-normal inspector exposes the real cone direction only near the crease",
      bent.bytes!.surface > normal.bytes!.surface &&
        openDirection[2]! > surfaceDirection[2]! + 20 &&
        openDirection[1]! + 15 < surfaceDirection[1]! &&
        bent.far.join() === normal.far.join(),
      {
        openDirection,
        surfaceDirection,
        far: [bent.far, normal.far],
        surface: [bent.bytes!.surface, normal.bytes!.surface],
      },
    );
    inspect = "none";
    policy.enabled = true;
    const beforeLoss = await draw("before-loss");
    const active = [...live.keys()];
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const afterLoss = await draw("after-loss");
    check(
      "a restored device rebinds the warm SSIL pipeline to its current attachments",
      beforeLoss.image.png === afterLoss.image.png &&
        beforeLoss.stats.intermediateBytes === afterLoss.stats.intermediateBytes &&
        afterLoss.programs === 0 &&
        live.size === 2 &&
        active.every((id) => !live.has(id)),
      {
        before: beforeLoss.near,
        after: afterLoss.near,
        programs: afterLoss.programs,
        old: active,
        current: [...live.keys()],
      },
    );
    for (const tier of ["medium", "low"] as const) {
      policy.enabled = true;
      render.setQuality(tier);
      const before = selections;
      const reduced = await draw(tier);
      check(
        tier + " skips the SSIL selector and spends no capture budget",
        selections === before &&
          reduced.stats.opaqueCopies === 0 &&
          reduced.bytes?.ssil === 0 &&
          reduced.near[0]! < 5,
        { before, selections, bytes: reduced.bytes, near: reduced.near },
      );
    }
  } finally {
    stop();
    s.dispose();
  }
  await indirectCameras();
}

async function indirectCameras() {
  let selected: number | undefined;
  const s = await makeApp(256, 96, {
    graphics3D: true,
    antialias: true,
    transparent: true,
    aa: "off",
    deband: false,
    ssil: (view, destination) =>
      destination === selected && view.camera === (selected ? offscreen : inset) && {},
  });
  const { app, assets, render, world } = s;
  const offscreen = world.spawn();
  const inset = world.spawn();
  const texture = targetTexture(assets, "indirect");
  try {
    world.set(s.camera, Camera2D, { layerMask: 1 });
    const pitch = -Math.atan(0.5) / 2;
    for (const eye of [offscreen, inset]) {
      addTransform3D(world, eye, { y: 2.5, z: 5, qx: Math.sin(pitch), qw: Math.cos(pitch) });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 4,
        order: eye === inset ? 1 : -1,
        layerMask: 2,
      });
    }
    world.add(offscreen, RenderTarget2D, {
      texture,
      width: 128,
      height: 96,
      samples: 4,
      clearAlpha: 0,
    });
    world.set(inset, Camera3D, { viewportX: 0.5, viewportWidth: 0.5 });
    s.sprite("target:indirect", 64, 48, 64, 64);
    const floor = world.spawn();
    addTransform3D(world, floor, { qx: -Math.SQRT1_2, qw: Math.SQRT1_2, scaleX: 4, scaleY: 6 });
    world.add(floor, Primitive3D, { kind: "plane", layer: 1 });
    world.add(floor, Surface3D, { color: 0xffffff, roughness: 1 });
    const panel = world.spawn();
    addTransform3D(world, panel, { y: 1, scaleX: 4, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane", layer: 1 });
    world.add(panel, Surface3D, {
      color: 0xff0000,
      subsurfaceMode: "separable",
      subsurfaceRadius: 0.2,
    });
    const sun = world.spawn();
    addTransform3D(world, sun, { z: 3 });
    world.add(sun, Light3D, { kind: "directional", layer: 1, intensity: Math.PI, color: 0xff0000 });
    await Effect.runPromise(assets.whenLoaded());
    render.setQuality("high");
    selected = texture;
    await Effect.runPromise(render.prepare("startup"));
    let previous: Uint8ClampedArray | undefined;
    for (selected of [texture, undefined]) {
      render.requestFrameDiagnostic();
      app.frame(0);
      const report = render.consumeFrameDiagnostic()!;
      const views = report.resources!.views;
      const named = views.find((v) => v.view.destination === texture)!;
      const screen = views.find((v) => v.view.entity === inset)!;
      const image = await s.pixels("display");
      const pixels = image.all();
      shots[selected ? "ssil-target" : "ssil-inset"] = image.png;
      const namedFloor = image.at(64, 54),
        screenFloor = image.at(192, 54);
      const on = selected ? namedFloor : screenFloor;
      const off = selected ? screenFloor : namedFloor;
      check(
        "4x MSAA routes one shared material's indirect light only to " +
          (selected ? "the named target" : "the screen camera"),
        on[0]! > 20 &&
          off[0] === 0 &&
          on[1] === 0 &&
          on[2] === 0 &&
          named.samples === 4 &&
          screen.samples === 4 &&
          named.opaqueCopies === Number(!!selected) &&
          screen.opaqueCopies === Number(!selected) &&
          report.spatial!.views.every((v) => v.targetBytes?.subsurface === 128 * 96 * 36),
        {
          namedFloor,
          screenFloor,
          copies: [named.opaqueCopies, screen.opaqueCopies],
          targets: report.spatial!.views.map((v) => v.targetBytes),
        },
      );
      if (previous) {
        let changed = 0,
          empty = 0,
          covered = 0;
        for (let i = 3; i < pixels.length; i += 4) {
          if (pixels[i] !== previous[i]) changed++;
          if (pixels[i] === 0) empty++;
          if (pixels[i] === 255) covered++;
        }
        check(
          "opaque indirect lighting and the shared SSS profile preserve both cameras' coverage",
          empty > 1000 && covered > 1000 && changed === 0,
          { empty, covered, changed },
        );
      }
      previous = pixels;
    }
  } finally {
    s.dispose();
  }
}
