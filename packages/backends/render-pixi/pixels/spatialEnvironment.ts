import { Camera2D, Camera3D } from "@takten/camera";
import { NULL_ENTITY } from "@takten/ecs";
import {
  Environment3D,
  Interior3D,
  Light3D,
  PlanarReflection3D,
  Primitive3D,
  ReflectionProbe3D,
  Sky3D,
  Surface3D,
} from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { BlendMode } from "@takten/render";
import { addTransform3D, reparent3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { check } from "./report";
import { makeApp } from "./scene";
import { capture } from "./spatialLighting";

export async function reflectionProbes() {
  const s = await makeApp(129, 65, {
    graphics3D: "presentation",
    published: await (await fetch("/published.json")).json(),
    presentationEntities: 24,
    aa: "off",
    deband: false,
  });
  try {
    const { render, assets, app } = s;
    const world = app.presentation;
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 65 / 32 });
    world.add(eye, Environment3D, { toneMapping: "linear", exposure: 0.2 });
    const panel = world.spawn();
    addTransform3D(world, panel, { scaleX: 5, scaleY: 3 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "standard", metalness: 1, roughness: 0.1 });
    render.setQuality("high");
    const baseline = (await capture(s)).diagnostic.spatial!;
    const street = assets.texture("sun.hdr");
    const room = assets.texture("room.exr");
    const walls = assets.texture("walls.png");
    const bands = assets.texture("bands.exr");
    await Effect.runPromise(assets.whenLoaded([street, room, walls, bands]));
    const sample = async (name: string, x = 64, y = 32) => {
      const frame = await capture(s, name, { pixel: { world: "presentation", camera: eye, x, y } });
      const report = frame.diagnostic.spatial!;
      const pixel = report.views[0]!.lighting!.pixel;
      if (pixel?.status !== "measured") throw new Error("missing reflection sample");
      return { rgb: pixel.color, bytes: report.environmentBytes ?? 0 };
    };
    world.set(eye, Environment3D, { image: street });
    const outside = await sample("probe-street");
    const probe = world.spawn();
    addTransform3D(world, probe);
    world.add(probe, ReflectionProbe3D, { image: room, blendDistance: 0.5 });
    const inside = await sample("probe-room");
    const edge = await sample("probe-boundary", 96);
    const halfway = await sample("probe-halfway", 88);
    check(
      "an axis-aligned reflection blends a local EXR into the global RGBE over half a metre",
      outside.rgb[0] > 3.5 &&
        inside.rgb[2] > 3.5 &&
        inside.rgb[2] > inside.rgb[0] * 3 &&
        inside.bytes === outside.bytes + 4_193_280 + 9 * 8 &&
        inside.rgb.every(
          (c, i) =>
            Number.isFinite(c) &&
            Math.abs(edge.rgb[i]! - outside.rgb[i]!) < 0.015 &&
            Math.abs(halfway.rgb[i]! - (c + outside.rgb[i]!) / 2) < 0.03,
        ),
      { outside, inside, edge, halfway },
    );
    // At 32 pixels per metre, a half-scale volume ends 16 pixels from the centre.
    world.set(probe, Transform3D, { scaleX: -0.5 });
    const scaledHalf = await sample("probe-scaled-blend", 76);
    const scaledEdge = await sample("probe-scaled-boundary", 80);
    world.set(probe, ReflectionProbe3D, { shape: "sphere" });
    const sphereHalf = await sample("probe-ellipsoid-blend", 76);
    const beyond = await sample("probe-ellipsoid-exterior", 81);
    check(
      "mirrored boxes and ellipsoids keep the blend margin in local metres",
      [scaledHalf, sphereHalf].every(({ rgb }) =>
        rgb.every((c, i) => Math.abs(c - halfway.rgb[i]!) < 0.03),
      ) &&
        [scaledEdge, beyond].every(({ rgb }) =>
          rgb.every((c, i) => Math.abs(c - outside.rgb[i]!) < 0.015),
        ),
      { scaledHalf, scaledEdge, sphereHalf, beyond },
    );
    world.set(probe, ReflectionProbe3D, { shape: "box" });
    const hardEdges = [];
    for (const blendDistance of [0, -0.5, NaN, Infinity]) {
      world.set(probe, ReflectionProbe3D, { blendDistance });
      hardEdges.push(await sample("probe-hard-edge-" + blendDistance, 80));
    }
    const pastEdge = await sample("probe-hard-exterior", 81);
    check(
      "zero, negative and nonfinite runtime margins select a hard edge without extending the box",
      hardEdges.every(({ rgb }) => rgb.every((c, i) => Math.abs(c - inside.rgb[i]!) < 0.015)) &&
        pastEdge.rgb.every((c, i) => Math.abs(c - outside.rgb[i]!) < 0.015),
      { hardEdges, pastEdge },
    );
    world.set(probe, Transform3D, { scaleX: 1 });
    world.set(probe, ReflectionProbe3D, { blendDistance: 0.5 });
    const zone = world.spawn();
    addTransform3D(world, zone, { scaleX: 4, scaleY: 2, scaleZ: 2 });
    world.add(zone, Interior3D, { skyVisibility: 0 });
    const sealed = await sample("probe-sealed");
    const hidden = await sample("probe-no-leak", 110);
    world.set(panel, Surface3D, { kind: "physical", clearcoat: 1, clearcoatRoughness: 0.18 });
    world.set(eye, Environment3D, { aoStrength: 1 });
    const coat = await sample("probe-clearcoat");
    check(
      "an unoccluded clearcoat under GTAO keeps its local reflection in a sealed room",
      coat.rgb.every(Number.isFinite) && coat.rgb[2] > 3.5 && coat.rgb[2] > 3 * coat.rgb[0],
      coat,
    );
    world.set(eye, Environment3D, { aoStrength: 0 });
    world.set(panel, Surface3D, { kind: "standard", clearcoat: 0, metalness: 0, roughness: 1 });
    const matte = await sample("probe-matte");
    world.set(eye, Environment3D, { image: 0 });
    const local = await sample("probe-local");
    check(
      "sealed rooms block outdoor IBL and retain local specular and SH diffuse lighting",
      sealed.rgb[2] > 3.5 &&
        hidden.rgb.every((c) => c < 0.005) &&
        matte.rgb[2] > 3.5 &&
        matte.rgb[2] > matte.rgb[0] * 3 &&
        matte.rgb.every((c, i) => Math.abs(c - local.rgb[i]!) < 0.02),
      { sealed, hidden, matte, local },
    );
    world.destroyImmediate(zone);
    world.set(panel, Surface3D, { kind: "physical", ior: 1 });
    world.set(probe, ReflectionProbe3D, { image: bands });
    const front = await sample("probe-sh-front");
    world.set(probe, Transform3D, { qy: 1, qw: 0 });
    const back = await sample("probe-sh-back");
    world.set(probe, Transform3D, { qx: Math.SQRT1_2, qy: 0, qw: Math.SQRT1_2 });
    const above = await sample("probe-sh-up");
    // Integrating cos(theta) over the hemisphere scales L1 by 2/3 and L2 by 1/4.
    const reference = [
      [1.4, 1.3, 1],
      [0.6, 1.3, 1],
      [1, 0.85, 1.4],
    ];
    check(
      "local diffuse irradiance preserves linear and quadratic spherical-harmonic bands",
      [front, back, above].every(({ rgb }, i) =>
        rgb.every((value, channel) => Math.abs(value - reference[i]![channel]!) < 0.035),
      ),
      { front, back, above },
    );
    // The tilted panel has normal (1, 0, 1) / sqrt(2). Stretching the room only
    // moves its walls. Reflecting its Z axis also reverses the linear red band.
    world.set(panel, Transform3D, { qy: Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) });
    world.set(probe, Transform3D, { qx: 0, qw: 1, scaleX: 4 });
    const tilted = await sample("probe-sh-stretched");
    world.set(probe, Transform3D, { scaleZ: -1 });
    const mirrored = await sample("probe-sh-mirrored");
    check(
      "a stretched probe preserves oblique diffuse normals and mirrors the signed capture axis",
      Math.abs(tilted.rgb[0] - (1 + 0.4 * Math.SQRT1_2)) < 0.035 &&
        Math.abs(mirrored.rgb[0] - (1 - 0.4 * Math.SQRT1_2)) < 0.035 &&
        [tilted, mirrored].every(({ rgb }) => Math.abs(rgb[1] - 1.075) < 0.035),
      { tilted, mirrored },
    );
    world.set(panel, Surface3D, { kind: "standard", ior: 1.5 });
    world.set(panel, Surface3D, { metalness: 1, roughness: 0.08 });
    // Reflect along (4, 0, 1). At x = -3 relative to the capture, the same ray
    // hits the far wall at (1, 0, 1) in a room with half extents (4, 1, 1).
    const tilt = Math.atan(4) / 4;
    world.set(panel, Transform3D, { qy: Math.sin(tilt), qw: Math.cos(tilt) });
    world.set(probe, Transform3D, { scaleX: 1, scaleZ: 1 });
    world.set(probe, ReflectionProbe3D, { halfExtentX: 4, blendDistance: 0 });
    const oblique = await sample("probe-ray-centre");
    world.set(probe, Transform3D, { x: 3 });
    const offset = await sample("probe-ray-offset");
    world.set(probe, ReflectionProbe3D, { halfExtentX: 1 });
    world.set(probe, Transform3D, { scaleX: 4 });
    const wallHit = await sample("probe-ray-scaled-offset");
    // Express the same wall with a very small local depth. The oblique ray
    // still exits through Z, even though its local Z component is almost zero.
    world.set(probe, Transform3D, { scaleZ: 2 ** 18 });
    world.set(probe, ReflectionProbe3D, { halfExtentZ: 2 ** -18 });
    const shallow = await sample("probe-ray-shallow");
    world.set(probe, Transform3D, { x: 0, scaleZ: 1 });
    world.set(probe, ReflectionProbe3D, { halfExtentZ: 1 });
    const stretched = await sample("probe-ray-scaled-centre");
    world.set(probe, ReflectionProbe3D, { boxProjection: false });
    const directional = await sample("probe-ray-directional");
    world.set(probe, ReflectionProbe3D, { shape: "sphere" });
    const ellipsoid = await sample("probe-ray-ellipsoid");
    check(
      "scaled walls project oblique reflections in metres and preserve directional captures",
      offset.rgb[0] > oblique.rgb[0] + 0.2 &&
        [wallHit, shallow].every(({ rgb }) =>
          rgb.every((c, i) => Math.abs(c - offset.rgb[i]!) < 0.015),
        ) &&
        [stretched, directional, ellipsoid].every(({ rgb }) =>
          rgb.every((c, i) => Math.abs(c - oblique.rgb[i]!) < 0.015),
        ),
      { oblique, offset, wallHit, shallow, stretched, directional, ellipsoid },
    );
    // Rotate the same room and mirror its long axis. The wall hit now points
    // along (-1, 0, -1) in the capture, including for an out-of-range mirror.
    world.set(probe, ReflectionProbe3D, { shape: "box", boxProjection: true });
    world.set(probe, Transform3D, {
      x: 3,
      qy: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 1,
      scaleZ: -4,
    });
    const reversedHit = await sample("probe-rotated-hit");
    world.add(panel, PlanarReflection3D, { maxDistance: 1 });
    const planar = await sample("probe-mirror-fallback");
    world.remove(panel, PlanarReflection3D);
    check(
      "rotated and mirrored boxes give the same wall direction to metals and planar fallbacks",
      [reversedHit, planar].every(
        ({ rgb }) =>
          Math.abs(rgb[0] - (1 - 0.6 * Math.SQRT1_2)) < 0.025 && Math.abs(rgb[1] - 1.3) < 0.025,
      ),
      { reversedHit, planar },
    );
    // Parent scale followed by a 45° child rotation shears the box. Its sampled
    // Z axis is parallel to the reflected (4, 0, 1) ray through the centre.
    const parent = world.spawn();
    addTransform3D(world, parent, { scaleX: 4 });
    world.set(probe, Transform3D, {
      x: 0,
      qy: Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
      scaleZ: 1,
    });
    reparent3D(world, probe, parent, false);
    const aligned = await sample("probe-sheared");
    const clear = await sample("probe-sheared-exterior", 112);
    check(
      "a sheared box keeps the sampled capture axis and clips at the transformed wall",
      Math.abs(aligned.rgb[0] - 1.6) < 0.025 &&
        Math.abs(aligned.rgb[1] - 2.2) < 0.025 &&
        clear.rgb.every((c) => c < 0.005),
      { aligned, clear },
    );
    reparent3D(world, probe, NULL_ENTITY, false);
    world.destroyImmediate(parent);
    world.set(panel, Transform3D, { qy: 0, qw: 1 });
    world.set(probe, Transform3D, { qy: 0, qw: 1 });
    world.set(probe, ReflectionProbe3D, { image: walls });
    const center = await sample("probe-walls");
    const corrected = await sample("probe-offset", 86);
    world.set(probe, ReflectionProbe3D, { boxProjection: false });
    const flat = await sample("probe-unprojected", 86);
    world.set(probe, ReflectionProbe3D, { shape: "sphere", boxProjection: true });
    const sphere = await sample("probe-sphere", 86);
    const corner = await sample("probe-corner", 88, 8);
    check(
      "box projection displaces an off-centre ray while sphere capture stays directional",
      center.rgb[0] > 0.85 &&
        corrected.rgb[2] > 0.85 &&
        flat.rgb[0] > 0.85 &&
        sphere.rgb[0] > 0.85 &&
        corner.rgb.every((c) => c < 0.005),
      { center, corrected, flat, sphere, corner },
    );
    world.set(probe, ReflectionProbe3D, { shape: "box", boxProjection: false });
    world.set(probe, Transform3D, { qy: Math.SQRT1_2, qw: Math.SQRT1_2, scaleZ: 0.5 });
    const facing = await sample("probe-rotated");
    const narrow = await sample("probe-narrow", 86);
    check(
      "capture axes and scaled extents follow the displayed transform",
      facing.rgb[2] > 0.85 && narrow.rgb.every((c) => c < 0.005),
      { facing, narrow },
    );
    world.set(probe, Transform3D, { qy: 0, qw: 1, scaleZ: 1 });
    world.set(probe, ReflectionProbe3D, { image: room, blendDistance: 0.5, priority: 1 });
    const neighbor = world.spawn();
    addTransform3D(world, neighbor, { x: 1 });
    world.add(neighbor, ReflectionProbe3D, { image: street, blendDistance: 0 });
    const shared = await sample("probe-overlap", 88);
    const next = await sample("probe-neighbor", 99);
    check(
      "a second local probe fills the first probe's blend margin",
      shared.rgb.every((c, i) => Math.abs(c - halfway.rgb[i]!) < 0.03) &&
        next.rgb.every((c, i) => Math.abs(c - outside.rgb[i]!) < 0.03),
      { shared, next },
    );
    world.set(probe, ReflectionProbe3D, { layer: 1 });
    world.set(neighbor, ReflectionProbe3D, { layer: 2 });
    world.set(neighbor, Transform3D, { x: 0 });
    world.set(eye, Camera3D, { layerMask: 3, viewportWidth: 0.5 });
    const second = world.spawn();
    addTransform3D(world, second, { z: 4 });
    world.add(second, Camera3D, {
      projection: "orthographic",
      height: 2,
      viewportX: 0.5,
      viewportWidth: 0.5,
      layerMask: 5,
    });
    world.add(second, Environment3D, { toneMapping: "linear", exposure: 0.2 });
    const sign = world.spawn();
    addTransform3D(world, sign, { x: -0.5, y: 0.5, z: 0.25, scaleX: 0.25, scaleY: 0.25 });
    world.add(sign, Primitive3D, { kind: "plane", layer: 1 });
    world.add(sign, Surface3D, { kind: "basic", texture: walls, wrapU: "repeat", uvScaleX: 2 });
    const warmOther = async (generation: string) => {
      const changes: string[] = [];
      const stop = render.traceResources(({ kind, owner }) => {
        if (
          owner === "spatial.environment" ||
          owner === "spatial.reflectionProbe.sh" ||
          owner === "spatial.sample"
        )
          changes.push(kind + " " + owner);
      });
      try {
        const before = await capture(s);
        const view = render.views.find((view) => view.camera === second);
        if (view?.kind !== "3d" || render.spatial.kind !== "rendered" || !render.spatial.warmupView)
          throw new Error("Missing second camera warmup");
        const warm = render.spatial.warmupView;
        for (const mode of ["selected", "current"] as const) {
          changes.length = 0;
          const step = app.stepIndex;
          if (mode === "selected") {
            await Effect.runPromise(warm(view));
            await Effect.runPromise(warm(view));
          } else {
            // The next camera selection can change before its picture is published.
            world.setField(eye, Camera3D, "active", false);
            await Effect.runPromise(render.prepare());
            world.setField(eye, Camera3D, "active", true);
          }
          const unchanged =
            app.stepIndex === step && render.views.some((item) => item.camera === eye);
          const after = await capture(s);
          const different = after.rgba.findIndex((byte, i) => byte !== before.rgba[i]);
          const compiled = after.diagnostic.stats.programsCompiled;
          check(
            generation +
              " " +
              mode +
              " warmup preserves the other camera's probe and transformed sampler",
            unchanged && !changes.length && different === -1 && compiled === 0,
            { changes: [...changes], different, compiled, unchanged },
          );
        }
        // The same owners must still retire after a complete presented frame without readers.
        changes.length = 0;
        world.setField(eye, Camera3D, "active", false);
        await capture(s);
        const firstIdle = changes.length;
        await capture(s);
        world.setField(eye, Camera3D, "active", true);
        check(
          generation + " idle retirement waits for a full frame without the first camera",
          firstIdle === 0 &&
            changes.length === 3 &&
            ["spatial.environment", "spatial.reflectionProbe.sh", "spatial.sample"].every((owner) =>
              changes.includes("release " + owner),
            ),
          { firstIdle, changes },
        );
      } finally {
        stop();
      }
    };
    const pair = async (name: string) => {
      const { rgba } = await capture(s, name);
      const at = (x: number) => Array.from(rgba.slice((32 * 129 + x) * 4, (32 * 129 + x) * 4 + 3));
      return [at(32), at(97)] as const;
    };
    await Effect.runPromise(render.prepare());
    const first = await pair("probe-cameras");
    await warmOther("initial");
    world.set(eye, Camera3D, { order: 1 });
    const reversed = await pair("probe-reversed");
    await s.loseGpu();
    const restored = await pair("probe-recovered");
    await warmOther("restored");
    world.destroyImmediate(sign);
    check(
      "two prepared cameras keep independent captures across order changes and device loss",
      [first, reversed, restored].every(
        ([blue, red]) => blue[2]! > 210 && red[0]! > 210 && blue[0]! < 140 && red[2]! < 140,
      ),
      { first, reversed, restored },
    );
    world.destroyImmediate(second);
    world.destroyImmediate(neighbor);
    world.set(eye, Camera3D, { layerMask: 1, viewportWidth: 1 });
    // Keep all channels inside the low tier's unsigned linear color attachment.
    world.set(probe, ReflectionProbe3D, {
      layer: 0,
      priority: 0,
      halfExtentX: 0.25,
      blendDistance: 0.25,
      intensity: 0.2,
    });
    // Higher-priority volumes occupy visible space but miss this receiver. A hidden layer,
    // an off-frustum volume and a disabled capture cannot displace an eligible one.
    world.set(panel, Transform3D, { scaleX: 0.125 });
    const extra = (x: number, priority: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { x });
      world.add(id, ReflectionProbe3D, {
        image: street,
        priority,
        halfExtentX: 0.12,
        blendDistance: 0,
      });
      return id;
    };
    extra(8, 99);
    world.set(extra(0, 98), ReflectionProbe3D, { layer: 3 });
    world.set(extra(0, 97), ReflectionProbe3D, { enabled: false });
    const others = Array.from({ length: 8 }, (_, i) => extra(0.5 + i * 0.15, 8 - i));
    const tierRows = [];
    for (const [tier, limit] of [
      ["high", 8],
      ["medium", 4],
      ["low", 1],
    ] as const) {
      render.setQuality(tier);
      for (const [i, id] of others.entries())
        world.set(id, ReflectionProbe3D, { enabled: i < limit });
      const omitted = await sample("probe-budget-" + tier);
      world.set(others[limit - 1]!, ReflectionProbe3D, { enabled: false });
      const included = await sample("probe-admitted-" + tier);
      tierRows.push({ tier, omitted, included });
    }
    check(
      "only the first 1, 4 and 8 visible probes fit the low, medium and high budgets",
      tierRows.every(
        ({ omitted, included }) =>
          omitted.rgb.every((c) => c < 0.005) &&
          included.rgb[2] > 0.7 &&
          included.rgb[2] > included.rgb[0] * 2,
      ),
      tierRows,
    );
    render.setQuality("high");
    world.set(probe, ReflectionProbe3D, { intensity: 1 });
    const tie = others[0]!;
    world.set(tie, ReflectionProbe3D, { enabled: true, priority: 0 });
    world.set(tie, Transform3D, { x: 0 });
    const earliest = await sample("probe-id");
    world.set(tie, Transform3D, { z: 0.25 });
    const nearer = await sample("probe-nearest");
    world.set(probe, ReflectionProbe3D, { priority: 1 });
    const priority = await sample("probe-priority");
    check(
      "priority, distance and full entity ID break overlaps in that order",
      earliest.rgb[2] > 3.5 && nearer.rgb[0] > 3.5 && priority.rgb[2] > 3.5,
      { earliest, nearer, priority },
    );
    world.destroyImmediate(tie);
    const grouped = [];
    for (const [i, x] of [-1.25, 1.25].entries()) {
      const mirror = world.spawn();
      grouped.push(mirror);
      addTransform3D(world, mirror, { x, scaleX: 0.125, scaleY: 3 });
      world.add(mirror, Primitive3D, { kind: "plane" });
      world.add(mirror, Surface3D, { kind: "standard", metalness: 1, roughness: 0.08 });
      const volume = extra(x, i + 3);
      grouped.push(volume);
      world.set(volume, ReflectionProbe3D, { image: i ? walls : street, intensity: i ? 1 : 0.125 });
    }
    const left = await sample("probe-instanced-left", 24);
    const middle = await sample("probe-instanced-centre");
    const right = await sample("probe-instanced-right", 104);
    check(
      "three compatible planes in disjoint volumes retain all three local captures",
      Math.abs(left.rgb[0] - 0.5) < 0.015 &&
        middle.rgb[2] > 3.5 &&
        right.rgb[0] > 0.85 &&
        right.rgb[2] < 0.1,
      { left, middle, right },
    );
    for (const id of grouped) world.destroyImmediate(id);
    world.destroyImmediate(probe);
    s.frame();
    s.frame();
    const unused = (await capture(s)).diagnostic.spatial!;
    check(
      "probe-only cubes and SH retire while their source images are still loaded",
      unused.environmentBytes === 0,
      unused.environmentBytes,
    );
    assets.release([street, room, walls, bands]);
    s.frame();
    s.frame();
    const final = (await capture(s)).diagnostic.spatial!;
    check(
      "retiring reflection images releases the local cubes, SH and source textures",
      final.environmentBytes === 0 &&
        final.textureBytes === baseline.textureBytes &&
        final.targetBytes - baseline.targetBytes === final.scratchBytes,
      [
        final.environmentBytes,
        final.textureBytes - baseline.textureBytes,
        final.targetBytes - baseline.targetBytes,
        final.scratchBytes,
      ],
    );
  } finally {
    s.dispose();
  }
}

export async function physicalSky() {
  const s = await makeApp(320, 180, {
    graphics3D: "presentation",
    presentationEntities: 12,
    aa: "off",
    deband: false,
  });
  try {
    const { app, render } = s;
    s.world.remove(s.camera, Camera2D);
    const world = app.presentation;
    const eye = world.spawn();
    addTransform3D(world, eye, { y: 2 });
    world.add(eye, Camera3D, { projection: "perspective", near: 0.1, far: 100000 });
    world.add(eye, Environment3D, { toneMapping: "linear" });
    const sun = world.spawn();
    addTransform3D(world, sun);
    world.add(sun, Light3D, { kind: "directional" });
    const point = (degrees: number) => {
      const a = ((degrees - 180) * Math.PI) / 360;
      world.set(sun, Transform3D, { qx: Math.sin(a), qw: Math.cos(a) });
    };
    render.setQuality("high");
    const base = (await capture(s)).diagnostic.spatial!.targetBytes;
    world.add(eye, Sky3D, { mode: "physical" });
    const sample = async (name: string, x = 230, y = 89) => {
      const picture = await capture(s, name, {
        pixel: { world: "presentation", camera: eye, x, y },
      });
      const report = picture.diagnostic.spatial!;
      const pixel = report.views[0]!.lighting!.pixel;
      if (pixel?.status !== "measured") throw new Error("missing sky sample");
      const index = 4 * (y * 320 + x);
      return {
        color: pixel.color,
        rgb: Array.from(picture.rgba.slice(index, index + 3)),
        bytes: report.targetBytes - base,
      };
    };
    point(90);
    const noon = await sample("sky-noon", 160, 20);
    const stable = await sample("sky-steady", 160, 20);
    point(4);
    const evening = await sample("sky-evening");
    point(0.05);
    const before = await sample("sky-sunset");
    point(-0.05);
    const after = await sample("sky-dusk");
    point(-6);
    const night = await sample("sky-twilight");
    const phases = { noon, stable, evening, before, after, night };
    check(
      "noon, grazing sunset and twilight have continuous finite linear sky radiance",
      Object.values(phases).every((row) => row.color.every((v) => Number.isFinite(v) && v >= 0)) &&
        noon.color[2] > noon.color[0] &&
        noon.color[2] > 0.05 &&
        before.color[0] > before.color[2] &&
        before.color[0] > night.color[0] &&
        before.color.every((v, i) => Math.abs(v - after.color[i]!) < 0.08 + 0.15 * v) &&
        noon.color.every((v, i) => v === stable.color[i]),
      phases,
    );
    const skyBytes = 8 * (256 * 64 + 32 * 32 + 192 * 108 + 512 * 256);
    check(
      "the physical lookup tables keep their allocation across time of day",
      Object.values(phases).every((row) => row.bytes === skyBytes),
      phases,
    );
    point(90);
    const wall = world.spawn();
    addTransform3D(world, wall, { z: -24000, y: 5000, scaleX: 24000, scaleY: 14000 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, { kind: "basic", color: 0 });
    const clear = await sample("sky-clear", 150, 52);
    world.set(eye, Sky3D, { aerialPerspective: true });
    const haze = await sample("sky-aerial", 150, 52);
    world.set(wall, Surface3D, { alphaMode: "blend", opacity: 0.5 });
    const glass = await sample("sky-glass", 150, 52);
    world.set(eye, Sky3D, { aerialPerspective: false });
    const plainGlass = await sample("sky-glass-clear", 150, 52);
    check(
      "a 32³ aerial volume adds in-scattering to opaque and blended surfaces",
      haze.bytes - clear.bytes === 32 ** 3 * 8 &&
        haze.color[2] > clear.color[2] + 0.05 &&
        glass.color[2] > plainGlass.color[2] + 0.02 &&
        glass.bytes === haze.bytes &&
        plainGlass.bytes === clear.bytes,
      { clear, haze, glass, plainGlass },
    );
    world.set(wall, Surface3D, { color: 0xffffff, blend: BlendMode.Add });
    const glow = await sample("sky-additive", 150, 52);
    world.set(eye, Sky3D, { aerialPerspective: true });
    const filtered = await sample("sky-additive-haze", 150, 52);
    world.set(wall, Surface3D, { opacity: 0 });
    const empty = await sample("sky-additive-empty", 150, 52);
    check(
      "aerial perspective attenuates additive emission and preserves the underlying sky",
      glow.color.every(
        (value, i) =>
          Math.abs(value - empty.color[i]! - 0.5) < 0.005 &&
          filtered.color[i]! > empty.color[i]! &&
          filtered.color[i]! < value - 0.02,
      ),
      { glow, filtered, empty },
    );
    world.set(eye, Sky3D, { aerialPerspective: false });
    world.set(wall, Surface3D, {
      kind: "standard",
      color: 0xffffff,
      metalness: 1,
      roughness: 0.15,
      alphaMode: "opaque",
      opacity: 1,
      blend: BlendMode.Normal,
    });
    world.set(eye, Environment3D, { sourceMode: "sky", skyRefreshAngle: Math.PI / 180 });
    const reflected = await sample("sky-reflection", 150, 52);
    point(89.6);
    const held = await sample("sky-reflection-held", 150, 52);
    point(-6);
    const dark = await sample("sky-reflection-twilight", 150, 52);
    check(
      "synchronized reflections hold sub-degree changes and follow twilight",
      reflected.bytes === skyBytes + 4_193_280 + 4_194_288 &&
        reflected.bytes === dark.bytes &&
        reflected.color.every((v, i) => Math.abs(v - held.color[i]!) < 0.001) &&
        reflected.color[2] > dark.color[2] + 0.03,
      { reflected, held, dark },
    );
    world.remove(wall, Primitive3D);
    world.remove(eye, Sky3D);
    const final = (await capture(s)).diagnostic.spatial!.targetBytes;
    check("removing the last physical sky releases its lookup tables", final === base, {
      final,
      base,
    });
  } finally {
    s.dispose();
  }
}

export async function environmentImages() {
  const s = await makeApp(128, 64, {
    graphics3D: "presentation",
    published: await (await fetch("/published.json")).json(),
    presentationEntities: 8,
    aa: "off",
    deband: false,
  });
  try {
    const { render, assets, app } = s;
    const world = app.presentation;
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    world.add(eye, Environment3D, { exposure: 0.125, toneMapping: "linear" });
    world.add(eye, Sky3D);
    const panel = world.spawn();
    addTransform3D(world, panel);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "standard", metalness: 1, roughness: 0.1 });
    render.setQuality("high");
    const base = (await capture(s)).diagnostic.spatial!;
    const initial = assets.retainedBytes();
    const hdr = assets.texture("sun.hdr");
    const exr = assets.texture("room.exr");
    await Effect.runPromise(assets.whenLoaded([hdr, exr]));
    const bytes = 8 * 4 * 8;
    check(
      "two decoded 8×4 half-float panoramas occupy 512 bytes",
      assets.retainedBytes() - initial === bytes * 2,
      assets.retainedBytes() - initial,
    );
    const read = async (image: number, label: string) => {
      world.set(eye, Sky3D, { image });
      world.set(eye, Environment3D, { image });
      const frame = await capture(s, label, {
        pixel: { world: "presentation", camera: eye, x: 64, y: 32 },
      });
      const report = frame.diagnostic.spatial!;
      const pixel = report.views[0]!.lighting!.pixel;
      if (pixel?.status !== "measured") throw new Error("expected measured environment pixel");
      return {
        color: pixel.color,
        sky: Array.from(frame.rgba.slice(32, 35)),
        texture: report.textureBytes - base.textureBytes,
        targets: report.targetBytes - base.targetBytes,
      };
    };
    world.set(eye, Sky3D, { image: hdr });
    const sky = (await capture(s)).diagnostic.spatial!;
    check(
      "displaying RGBE alone adds one RGBA16F image and no PMREM target",
      sky.textureBytes === base.textureBytes + bytes && sky.targetBytes === base.targetBytes,
      [sky.textureBytes - base.textureBytes, sky.targetBytes - base.targetBytes],
    );
    const bright = await read(hdr, "environment-hdr");
    const shared = await read(hdr, "environment-shared");
    const indoor = await read(exr, "environment-exr");
    const cube = 4_193_280;
    const scratch = 4_194_288;
    check(
      "the background and metal share one upload and one PMREM for each HDR asset",
      bright.texture === bytes &&
        bright.targets === scratch + cube &&
        shared.targets === bright.targets &&
        shared.texture === bright.texture &&
        indoor.texture === 2 * bytes &&
        indoor.targets === scratch + 2 * cube,
      { bright, shared, indoor },
    );
    world.set(eye, Sky3D, { image: 0 });
    world.set(eye, Environment3D, { image: 0 });
    assets.release([hdr, exr]);
    s.frame();
    s.frame();
    const released = (await capture(s)).diagnostic.spatial!;
    check(
      "releasing the panoramas retires their uploads, filtered cubes and scratch",
      released.textureBytes === base.textureBytes &&
        released.targetBytes === base.targetBytes &&
        initial === assets.retainedBytes() &&
        released.environmentBytes === 0,
      [
        released.textureBytes - base.textureBytes,
        released.targetBytes - base.targetBytes,
        assets.retainedBytes() - initial,
        released.scratchBytes,
        released.conversionBytes,
        released.environmentBytes,
      ],
    );
    const white = assets.texture("white.png");
    await Effect.runPromise(assets.whenLoaded([white]));
    const clamped = await read(white, "environment-ldr");
    check(
      "RGBE and OpenEXR preserve above-unity radiance in metal highlights and sky",
      bright.color[0] > 3.5 &&
        indoor.color[2] > 3.5 &&
        bright.color[0] > 3.5 * clamped.color[0] &&
        clamped.color[0] > 0.9 &&
        bright.sky[0]! > 180 &&
        indoor.sky[2]! > 180 &&
        clamped.sky[0]! < 110,
      { bright, indoor, clamped },
    );
    world.remove(eye, Sky3D);
    world.remove(eye, Environment3D);
    assets.release([white]);
    s.frame();
    s.frame();
    const atlas = (await capture(s)).diagnostic.spatial!;
    check(
      "releasing an atlas sky leaves only the reusable conversion pool",
      atlas.textureBytes === base.textureBytes &&
        atlas.targetBytes - base.targetBytes === atlas.scratchBytes &&
        initial === assets.retainedBytes() &&
        atlas.environmentBytes === 0 &&
        atlas.conversionBytes === 0,
      [atlas.scratchBytes, atlas.conversionBytes, atlas.environmentBytes],
    );
    const state = s.world.stateHash();
    app.frame(0);
    check(
      "environment rendering leaves the simulation unchanged",
      s.world.stateHash() === state,
      state,
    );
    const walls = assets.texture("walls.png");
    await Effect.runPromise(assets.whenLoaded([walls]));
    world.add(eye, Sky3D, { intensity: 0.5 });
    world.add(eye, Environment3D, {
      exposure: 0.125,
      toneMapping: "linear",
      sourceMode: "sky",
      intensity: 0.5,
    });
    const front = await read(walls, "environment-front");
    world.set(eye, Sky3D, { yaw: Math.PI });
    const back = await read(walls, "environment-back");
    check(
      "linked image lighting follows sky rotation and multiplies both intensity controls",
      front.sky[2]! > 65 &&
        front.sky[0]! < 3 &&
        back.sky[0]! > 65 &&
        back.sky[2]! < 3 &&
        Math.abs(front.color[0] - 0.25) < 0.015 &&
        Math.abs(back.color[2] - 0.25) < 0.015 &&
        front.targets === back.targets,
      { front, back },
    );
    world.remove(eye, Sky3D);
    world.remove(eye, Environment3D);
    assets.release([walls]);
    s.frame();
    s.frame();
    const log = ringSink();
    configureLogging({ level: "warning", sinks: [log] });
    try {
      for (const path of ["damaged-sun.hdr", "damaged-room.exr"]) {
        const handle = assets.texture(path);
        const failure = await Effect.runPromise(Effect.flip(assets.whenLoaded([handle])));
        const records = log.records().map((r) => String(r.properties.error));
        check(
          "the runtime rejects truncated " + path + " with its logical name before upload",
          failure._tag === "AssetLoadError" &&
            failure.path === path &&
            failure.message.includes(path) &&
            failure.message.includes("truncated") &&
            records.length === 1 &&
            records[0]!.includes(failure.message) &&
            assets.retainedBytes() === initial,
          { message: failure.message, records },
        );
        log.clear();
      }
    } finally {
      configureLogging({ level: "warning" });
    }
  } finally {
    s.dispose();
  }
}
