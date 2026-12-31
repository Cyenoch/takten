import { Camera3D } from "@takten/camera";
import { Environment3D, Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { distribute, field } from "./lightingClusters";
import { check } from "./report";
import { BACKEND, makeApp } from "./scene";
import { capture, compareLighting, rgb } from "./spatialLighting";

// Measure the width of each axis through the highlight at half its peak, in pixels.
function profile(image: Awaited<ReturnType<typeof capture>>) {
  const mid = image.width / 2;
  const peak = rgb(image, mid, mid)[0];
  let width = 0;
  let height = 0;
  for (let i = 0; i < image.width; i++) {
    if (rgb(image, i, mid)[0] > peak * 0.5) width++;
    if (rgb(image, mid, i)[0] > peak * 0.5) height++;
  }
  return { peak, width, height };
}

export async function lightingArea() {
  const s = await makeApp(160, 160, { graphics3D: true, aa: "off", deband: false });
  const { world, render } = s;
  const live = new Map<number, number>();
  const stop = render.traceResources(({ id, kind, bytes, owner }) => {
    if (owner !== "spatial.areaLights") return;
    if (kind === "create") live.set(id, bytes);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    const { eye, panel } = field(s);
    world.set(eye, Camera3D, { projection: "perspective" });
    world.set(panel, Surface3D, { kind: "physical", metalness: 1, roughness: 0.16 });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 2 });
    world.add(lamp, Light3D, { kind: "rectArea", width: 4, height: 0.5, intensity: 0.9 });
    render.setQuality("low");
    const low = await capture(s);
    check(
      "low quality reports the excluded panel and allocates no LTC textures",
      low.diagnostic.spatial!.views[0]!.lighting?.lights[0]?.decision === "budget" &&
        rgb(low, 80, 80)[0] === 0 &&
        live.size === 0,
      { lights: low.diagnostic.spatial!.views[0]!.lighting?.lights, live: [...live] },
    );
    render.setQuality("high");
    await Effect.runPromise(render.prepare("startup"));
    const prepared = [...live.keys()];
    const glossy = await capture(s, "lighting-area-glossy");
    const caps = glossy.diagnostic.spatial!.caps!;
    const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : null;
    const info = gl?.getExtension("WEBGL_debug_renderer_info");
    const adapter = s.devices.at(-1)?.adapterInfo;
    const driver = gl
      ? gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)
      : adapter?.description || adapter?.architecture || adapter?.vendor;
    const tableBytes = 64 * 64 * 4 * (caps.float32Filterable ? 4 : 2);
    check(
      "the first draw reuses the prepared pipeline and both LTC tables",
      glossy.diagnostic.stats.programsCompiled === 0 &&
        prepared.length === 2 &&
        live.size === 2 &&
        prepared.every((id) => live.get(id) === tableBytes),
      {
        driver,
        backend: BACKEND,
        reversedZ: caps.reversedZ,
        compiled: glossy.diagnostic.stats.programsCompiled,
        prepared,
        tables: [...live],
      },
    );
    const horizontal = profile(glossy);
    world.set(eye, Camera3D, { projection: "orthographic" });
    const headOn = profile(await capture(s, "lighting-area-orthographic"));
    check(
      "an orthographic receiver facing the camera reflects the full panel",
      headOn.peak > 0.5 && headOn.width > 4 * headOn.height,
      headOn,
    );
    world.set(panel, Surface3D, { color: 0, clearcoat: 1, clearcoatRoughness: 0.16 });
    world.set(lamp, Light3D, { width: 2, height: 1 });
    const coat = profile(await capture(s, "lighting-area-coat"));
    check(
      "the clearcoat reflects the resized panel over a black metallic base",
      coat.peak > 0.02 &&
        Math.abs(coat.width - headOn.width / 2) <= 2 &&
        Math.abs(coat.height - headOn.height * 2) <= 2,
      coat,
    );
    world.set(panel, Surface3D, { color: 0xffffff, clearcoat: 0 });
    world.set(lamp, Light3D, { width: 4, height: 0.5 });
    world.set(eye, Camera3D, { projection: "perspective" });
    world.setField(panel, Surface3D, "roughness", 0.5);
    const rough = profile(await capture(s, "lighting-area-rough"));
    check(
      "the long glossy highlight broadens and dims with surface roughness",
      horizontal.peak > 0.5 &&
        horizontal.width > 4 * horizontal.height &&
        rough.width > 1.5 * rough.height &&
        rough.height > horizontal.height &&
        rough.peak < horizontal.peak * 0.8,
      { horizontal, rough },
    );
    world.setField(panel, Surface3D, "roughness", 0.16);
    world.set(lamp, Transform3D, { qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
    const vertical = profile(await capture(s, "lighting-area-rolled"));
    check(
      "rolling the light exchanges its highlight axes",
      vertical.peak > 0.5 &&
        Math.abs(vertical.width - horizontal.height) <= 2 &&
        Math.abs(vertical.height - horizontal.width) <= 2,
      { horizontal, vertical },
    );
    world.set(lamp, Transform3D, { qz: 0, qy: 1, qw: 0 });
    const back = await capture(s);
    world.set(lamp, Transform3D, { qy: 0, qw: 1 });
    world.set(panel, Surface3D, { kind: "standard", roughness: 1, metalness: 0 });
    const matte = await capture(s, "lighting-area-diffuse", {
      pixel: { world: "game", camera: eye, x: 80, y: 80, light: { domain: 0, entity: lamp } },
    });
    const center = rgb(matte, 80, 80)[0];
    const edge = rgb(matte, 80, 135)[0];
    const sample = matte.diagnostic.spatial!.views[0]!.lighting?.pixel;
    check(
      "pixel inspection isolates the panel's diffuse response",
      sample?.status === "measured" &&
        sample.light?.entity === lamp &&
        sample.withoutLight?.[0] === 0 &&
        !!sample.contribution &&
        Math.abs(sample.contribution[0] - center) < 0.005,
      sample,
    );
    check(
      "only the local negative Z face lights the matte panel and its falloff is gradual",
      rgb(back, 80, 80)[0] === 0 && center > 0.04 && center > 2 * edge && edge > 0,
      { center, edge, back: rgb(back, 80, 80) },
    );
    for (const axis of ["scaleY", "scaleZ"] as const) {
      world.setField(lamp, Transform3D, axis, 0);
      const collapsed = await capture(s);
      const row = collapsed.diagnostic.spatial!.views[0]!.lighting?.lights[0];
      check(
        "a panel with collapsed " + axis + " stays dark until its transform recovers",
        row?.decision === "invalid-direction" && rgb(collapsed, 80, 80)[0] === 0,
        row,
      );
      world.setField(lamp, Transform3D, axis, 2);
    }
    render.setQuality("medium");
    compareLighting(
      "medium restores the physical dimensions regardless of scale",
      await capture(s),
      matte,
    );
    const original = [...live.keys()];
    await s.loseGpu();
    compareLighting("device replacement restores the area-light tables", await capture(s), matte);
    check(
      "only the current device retains the two tables",
      live.size === 2 && original.every((id) => !live.has(id)),
      { original, live: [...live] },
    );
    for (const dimension of ["width", "height"] as const) {
      world.setField(lamp, Light3D, dimension, 0);
      let message: string | undefined;
      try {
        s.app.frame(0);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        message = error.message;
      }
      check(
        "frame synchronization identifies a zero " + dimension,
        message?.includes("entity " + lamp + " Light3D." + dimension) === true,
        { message },
      );
      world.setField(lamp, Light3D, dimension, dimension === "width" ? 4 : 0.5);
    }
    compareLighting("repairing the invalid dimensions restores the panel", await capture(s), matte);

    // Divide the same flux over the full budget. A brighter extra panel must lose on priority.
    const panels = [lamp];
    for (let i = 1; i <= 8; i++) {
      const extra = world.spawn();
      addTransform3D(world, extra, { z: 2 });
      world.add(extra, Light3D, { kind: "rectArea", width: 4, height: 0.5 });
      if (i === 8) world.set(extra, Light3D, { priority: -1, intensity: 10, color: 0x00ff00 });
      else panels.push(extra);
    }
    for (const [tier, limit] of [
      ["medium", 4],
      ["high", 8],
    ] as const) {
      render.setQuality(tier);
      for (const id of panels) world.setField(id, Light3D, "intensity", 0.9 / limit);
      const full = await capture(s);
      const view = full.diagnostic.spatial!.views[0]!;
      check(
        tier + " reports the exact area-light budget",
        view.selection?.omittedLights === 9 - limit &&
          view.lighting?.lights.filter((l) => l.decision === "admitted").length === limit,
        view.lighting?.lights,
      );
      compareLighting(tier + " integrates each admitted panel once", full, matte);
    }
    world.set(eye, Camera3D, { projection: "orthographic", height: 12 });
    const lamps = distribute(s, 256);
    const point = lamps[0]!;
    world.set(point, Transform3D, { x: 0, y: 0, z: 0.8 });
    world.set(point, Light3D, { castShadow: true, intensity: 1.6 });
    // The blocker at half depth casts onto x = 0.34 m while leaving that pixel in view.
    const blocker = world.spawn();
    addTransform3D(world, blocker, { x: 0.17, z: 0.4, scaleX: 0.12, scaleY: 0.3, scaleZ: 0.08 });
    world.add(blocker, Primitive3D, { castShadow: true });
    const mixed = await capture(s, undefined, {
      pixel: { world: "game", camera: eye, x: 84, y: 80, light: { domain: 0, entity: point } },
    });
    const lighting = mixed.diagnostic.spatial!.views[0]!.lighting!;
    const shadow = lighting.pixel;
    check(
      "eight panels coexist with 256 local lights including a mapped point",
      lighting.clusters?.slots.length === 255 &&
        mixed.diagnostic.spatial!.views[0]!.selection?.omittedLights === 1 &&
        lighting.lights.filter((l) => l.decision === "admitted").length === 264 &&
        lighting.lights.filter((l) => l.shadow === "mapped").length === 1 &&
        shadow?.status === "measured" &&
        shadow.visibleFraction !== undefined &&
        shadow.visibleFraction < 0.01 &&
        !!shadow.withoutShadow &&
        shadow.withoutShadow[0] > shadow.color[0] + 0.1,
      { slots: lighting.clusters?.slots.length, shadows: lighting.shadows, shadow },
    );
    world.setField(eye, Environment3D, "localLights", "direct");
    compareLighting("LTC and local shadows agree across traversal modes", mixed, await capture(s));
    render.setQuality("low");
    const limited = (await capture(s)).diagnostic.spatial!.views[0]!;
    const admitted = limited.lighting!.lights.filter((l) => l.decision === "admitted");
    check(
      "low quality keeps the four highest priority local lights under mixed load",
      limited.selection?.omittedLights === 261 &&
        admitted.length === 4 &&
        lamps.slice(0, 4).every((id) => admitted.some((l) => l.entity === id)),
      admitted,
    );
  } finally {
    stop();
    s.dispose();
  }
}
