import type { PublishedAssets } from "@takten/build/runtime";
import { RenderTarget2D, targetTexture } from "@takten/render";
import type { ModelDescriptor3D } from "@takten/assets";
import { Effect } from "effect";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  Cutaway3D,
  Environment3D,
  Light3D,
  LightProbeVolume3D,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  Primitive3D,
  Surface3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { addTransform3D, StaticTransform3D, Transform3D } from "@takten/transform";
import type { PixiRender } from "../src/index";
import { check } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";
import { capture, compareLighting, mountPanel, rgb } from "./spatialLighting";

async function pick({ render, world }: Scene, x: number, y: number, owners = world) {
  const view = render.views[0];
  if (view?.kind !== "3d" || render.spatial.kind !== "rendered")
    throw new Error("missing displayed 3D view");
  const result = await render.spatial.pick(view, x, y);
  return result.kind === "hit" && result.world === owners ? result.entity : result.kind;
}

async function identities({ render }: Scene) {
  const view = render.views[0];
  if (view?.kind !== "3d") throw new Error("missing displayed 3D view");
  const { rgba } = await (render as PixiRender).readSpatialIds(view);
  return rgba;
}

function compareIds(label: string, actual: Uint8Array, reference: Uint8Array) {
  const mismatch = actual.findIndex((byte, i) => byte !== reference[i]);
  check(
    label + " preserves the full displayed ID raster",
    actual.length === reference.length && reference.some((byte) => byte > 0) && mismatch === -1,
    { mismatch, actual: actual[mismatch], expected: reference[mismatch] },
  );
}

export async function staticGeometry() {
  const s = await makeApp(320, 160, { graphics3D: true, presentationEntities: 8 });
  const { world, render } = s;
  const owned = new Map<number, number>();
  const stop = render.traceResources(({ kind, owner, bytes, id }) => {
    if (!owner?.startsWith("spatial.batched/")) return;
    if (kind === "create") owned.set(id, bytes);
    if (kind === "release") owned.delete(id);
  });
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 8 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 4, far: 16 });
    world.add(eye, Environment3D, { toneMapping: "linear", shadowCache: false });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 12, scaleY: 6, z: -1 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(wall, Surface3D, { color: 0xb0b0b0 });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { x: -1.5, y: 1, z: 4 });
    world.add(lamp, Light3D, {
      kind: "spot",
      intensity: 34,
      range: 12,
      castShadow: true,
      occlusion: "required",
    });
    const volume = await mountPanel(s);
    const objects = (["box", "sphere", "cylinder"] as const).map((kind, i) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: (i - 1) * 1.6, z: 0.3 });
      world.add(id, Primitive3D, { kind, castShadow: true, receiveShadow: true });
      world.add(id, Surface3D, { color: 0xa6c7eb });
      return id;
    });
    // A newer pick supersedes an outstanding read for the same display.
    const owners = async () => [
      await pick(s, 96, 80),
      await pick(s, 160, 80),
      await pick(s, 224, 80),
    ];
    const reference = await capture(s, "batch-static-reference");
    const originalIds = await identities(s);
    const individual = await owners();
    for (const id of objects) world.addTag(id, StaticTransform3D);
    const result = await capture(s, "batch-static");
    compareIds("Static multi-geometry batching", await identities(s), originalIds);
    const batched = await owners();
    const report = result.diagnostic.spatial!;
    const view = report.views[0]!;
    const stats = view.batches?.filter((b) => b.key.startsWith("batched/"));
    const old = reference.diagnostic.spatial!.views[0]!;
    compareLighting(
      "a packed box, sphere and cylinder match individual lit draws and spot shadows",
      result,
      reference,
    );
    check(
      "one color and one shadow submission replace six geometry draws",
      stats?.length === 1 &&
        stats[0]!.instances === 3 &&
        stats[0]!.draws === 2 &&
        view.instances === 3 &&
        old.draws - view.draws === 4 &&
        old.triangles === view.triangles,
      {
        stats,
        instances: view.instances,
        draws: [old.draws, view.draws],
        triangles: [old.triangles, view.triangles],
      },
    );
    check(
      "each distinct packed geometry keeps its sampled owner",
      individual.join() === objects.join() && batched.join() === objects.join(),
      { individual, batched, objects },
    );
    const bytes = Array.from(owned.values()).reduce((a, b) => a + b, 0);
    const native =
      BACKEND === "webgl2" && !!s.canvas.getContext("webgl2")!.getExtension("WEBGL_multi_draw");
    check(
      "the device selects the " + (native ? "native multi-draw" : "compact index") + " backend",
      owned.size === (native ? 2 : 1),
      { native, buffers: owned.size },
    );
    const lighting = view.lighting;
    check(
      "batch allocation, projected shadow, probe and sampler diagnostics describe the submitted view",
      bytes > 0 &&
        report.batchBytes === bytes &&
        report.geometryBytes > 0 &&
        report.geometryBytes + report.textureBytes >= bytes &&
        (report.shadowAtlasBytes ?? 0) > 0 &&
        report.targetBytes >= report.shadowAtlasBytes! &&
        (report.probeBytes ?? 0) > 0 &&
        lighting?.probes.some((p) => p.decision === "admitted") === true &&
        lighting.lights.some((l) => l.kind === "spot" && l.shadow === "mapped") &&
        (view.peakSamplers ?? 0) > 0 &&
        view.peakSamplers! <= report.caps!.maxTextureImageUnits,
      {
        bytes,
        batch: report.batchBytes,
        geometry: report.geometryBytes,
        targets: report.targetBytes,
        shadows: report.shadowAtlasBytes,
        probes: report.probeBytes,
        samplers: view.peakSamplers,
        caps: report.caps,
      },
    );
    const inspected = await capture(s, undefined, {
      pixel: { camera: eye, world: "game", x: 160, y: 80, light: { domain: 0, entity: lamp } },
    });
    const pixel = inspected.diagnostic.spatial!.views[0]!.lighting?.pixel;
    check(
      "lighting inspection identifies the original sphere and its probe",
      pixel?.status === "measured" &&
        pixel.reference?.owner?.entity === objects[1] &&
        pixel.reference?.probe?.entity === volume,
      pixel?.status === "measured" ? pixel.reference : pixel?.status,
    );
    world.set(eye, Environment3D, { shadows: false });
    const direct = await capture(s);
    let shade = 0;
    for (let i = 0; i < direct.rgba.length; i += 4)
      if (direct.rgba[i]! > result.rgba[i]! + 8) shade++;
    s.app.presentation.set(volume, LightProbeVolume3D, { enabled: false });
    const unlit = await capture(s);
    const bounce = rgb(direct, 172, 80)[0] - rgb(unlit, 172, 80)[0];
    check(
      "the packed receivers and shadow map contribute visible light",
      shade > 100 && bounce > 0.01,
      { shade, bounce },
    );
    const still = await capture(s);
    const stable = still.diagnostic.spatial!.views[0]!.batches?.find((b) =>
      b.key.startsWith("batched/"),
    );
    check(
      "stable geometry stays resident",
      stable?.reallocations === 0 && stable.uploadedBytes < 64,
      { stable },
    );
    world.set(objects[1]!, Transform3D, { x: 12 });
    const clipped = await capture(s);
    const clippedView = clipped.diagnostic.spatial!.views[0]!;
    const clippedOwners = await owners();
    check(
      "one off-screen prop leaves two visible props in one draw",
      clippedView.instances === 2 &&
        clippedView.batches?.some((b) => b.draws === 1 && b.instances === 3) === true &&
        clippedView.triangles! < still.diagnostic.spatial!.views[0]!.triangles! &&
        clippedOwners.join() === [objects[0], wall, objects[2]].join(),
      { instances: clippedView.instances, batches: clippedView.batches, clippedOwners },
    );
    world.set(objects[1]!, Transform3D, { x: 0 });
    world.set(objects[1]!, Primitive3D, { kind: "plane" });
    const replaced = await capture(s);
    world.set(objects[1]!, Primitive3D, { kind: "sphere" });
    const restored = await capture(s);
    const reused = restored.diagnostic.spatial!.views[0]!.batches?.find((b) =>
      b.key.startsWith("batched/"),
    );
    const restoredOwners = await owners();
    check(
      "replacing and restoring an interior range reuses capacity and owners",
      replaced.diagnostic.spatial!.views[0]!.triangles! <
        still.diagnostic.spatial!.views[0]!.triangles! &&
        reused?.reallocations === 0 &&
        reused.instances === 3 &&
        reused.uploadedBytes > 0 &&
        restoredOwners.join() === objects.join(),
      { reused, restoredOwners },
    );
    compareLighting("repacking restores the original transformed triangles", restored, still);
    for (const id of objects) world.destroyImmediate(id);
    const empty = await capture(s);
    check(
      "retiring the last geometry releases the physical pool",
      owned.size === 0 && empty.diagnostic.spatial!.batchBytes === 0,
      { retained: owned.size },
    );
  } finally {
    stop();
    s.dispose();
  }
}

// Four distinct non-indexed patches. Each pair fits in 65,536 vertices.
export async function staticOverflow() {
  const path = "tiles.glb";
  const widths = [60, 61, 62, 63];
  const heights = 62;
  const row = widths.map((width) => width * heights * 6);
  const data = new Float32Array(row.reduce((a, b) => a + b) * 3);
  const nodes = widths.map((_, mesh) => ({
    name: "tile" + mesh,
    mesh,
    translation: [mesh - 1.5, 0, 0],
  }));
  let at = 0;
  const accessors = widths.map((width, i) => {
    const byteOffset = at * 4;
    for (let y = 0; y < heights; y++) {
      const bottom = y / heights - 0.5;
      const top = (y + 1) / heights - 0.5;
      for (let x = 0; x < width; x++) {
        const left = x / width - 0.5;
        const right = (x + 1) / width - 0.5;
        data.set(
          [
            left,
            bottom,
            0,
            right,
            bottom,
            0,
            left,
            top,
            0,
            right,
            bottom,
            0,
            right,
            top,
            0,
            left,
            top,
            0,
          ],
          at,
        );
        at += 18;
      }
    }
    return {
      bufferView: 0,
      byteOffset,
      componentType: 5126,
      type: "VEC3",
      count: row[i],
      min: [-0.5, -0.5, 0],
      max: [0.5, 0.5, 0],
    };
  });
  const descriptor: ModelDescriptor3D = {
    version: 1,
    bufferBytes: data.byteLength,
    decodedBufferBytes: data.byteLength,
    scenes: ["Main"],
    defaultScene: "Main",
    materials: ["tile"],
    clips: [],
    nodeNames: nodes.map((n) => n.name),
    bounds: null,
    resources: [{ uri: "0.bin", path: path + ".parts/abcdef/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scenes: [{ name: "Main", nodes: [0, 1, 2, 3] }],
      nodes,
      accessors,
      meshes: nodes.map(({ mesh }) => ({
        primitives: [{ attributes: { POSITION: mesh }, material: 0 }],
      })),
      materials: [{ name: "tile", extensions: { KHR_materials_unlit: {} } }],
      bufferViews: [{ buffer: 0, byteLength: data.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
    },
  };
  const platform = {
    fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
    fetchBytes: () => Effect.succeed(new Uint8Array(data.buffer)),
  };
  const s = await makeApp(192, 64, { graphics3D: true, platform });
  try {
    const { world, assets } = s;
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const id = world.spawn();
    addTransform3D(world, id);
    world.add(id, Model3D, { source: assets.asset("model3d", path) });
    await Effect.runPromise(assets.whenLoaded());
    const reference = await capture(s);
    world.addTag(id, StaticTransform3D);
    const batch = await capture(s);
    const view = batch.diagnostic.spatial!.views[0]!;
    const base = reference.diagnostic.spatial!.views[0]!;
    const groups = view.batches?.filter((b) => b.key.startsWith("batched/")) ?? [];
    const owners = [];
    for (const x of [48, 80, 112, 144]) owners.push(await pick(s, x, 32));
    compareLighting("non-indexed overflow preserves every visible triangle", batch, reference);
    check(
      "two physical pools submit four tiles, with full ownership on both sides of the split",
      groups.length === 2 &&
        groups.every((g) => g.instances === 2 && g.draws === 1 && g.uploadedBytes > 0) &&
        groups.reduce((n, g) => n + g.triangles!, 0) === data.length / 9 &&
        base.draws === view.draws + 2 &&
        base.triangles === view.triangles &&
        owners.every((owner) => owner === id) &&
        owners.every((_, i) => rgb(batch, 48 + 32 * i, 32)[0] > 0.5),
      { groups, owners, draws: [base.draws, view.draws] },
    );
  } finally {
    s.dispose();
  }
}

function checkOutline(
  name: string,
  active: Uint8ClampedArray,
  bare: Uint8ClampedArray,
  width: number,
  actor: number,
) {
  let selected = 0,
    other = 0,
    inside = 0;
  for (let i = 0; i < active.length; i += 4) {
    if (active[i]! <= 240 || active[i + 1]! >= 10 || active[i + 2]! <= 240) continue;
    const x = (i / 4) % width,
      y = Math.floor(i / 4 / width);
    if (Math.floor(x / 64) === actor && y < 64) selected++;
    else other++;
    if (bare[i]! + bare[i + 1]! + bare[i + 2]! > 0) inside++;
  }
  check(
    name + " outline selects only the original displaced silhouette",
    selected > 50 && !other && !inside,
    { selected, other, inside },
  );
}

export async function skinnedCrowd() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await makeApp(512, 256, { graphics3D: true, published });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    function eye() {
      const id = world.spawn();
      addTransform3D(world, id, { z: 10 });
      world.add(id, Camera3D, { projection: "orthographic", height: 8, far: 30 });
      world.add(id, Environment3D, { toneMapping: "linear", shadowCache: false });
      return id;
    }
    const camera = eye();
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 0.85 });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { x: -3, y: 2, z: 9 });
    world.add(lamp, Light3D, {
      kind: "spot",
      range: 30,
      intensity: 240,
      angle: 1.15,
      castShadow: true,
      occlusion: "required",
    });
    const source = assets.asset("model3d", "Fox.glb");
    const actors = Array.from({ length: 32 }, (_, i) => {
      const id = world.spawn();
      const scale = 0.009;
      addTransform3D(world, id, {
        x: 2 * (i % 8) - 7,
        y: 2.55 - 2 * Math.floor(i / 8),
        qy: Math.SQRT1_2,
        qw: Math.SQRT1_2,
        scaleX: scale,
        scaleY: scale,
        scaleZ: scale,
      });
      world.add(id, Model3D, { source, castShadow: true });
      world.add(id, ModelAnimation3D, { clip: "Walk", playing: false, seconds: i / 64 });
      // Each independent, inactive cutaway is a material partition for non-ranged casters.
      world.add(id, Cutaway3D, { group: i + 1 });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const reference = await capture(s, "batch-skin-reference");
    const originalIds = await identities(s);
    const individual = reference.diagnostic.spatial!.views[0]!;
    for (const actor of actors) world.remove(actor, Cutaway3D);
    const packed = await capture(s, "batch-skin");
    compareIds("Crowd skinning", await identities(s), originalIds);
    const spatial = packed.diagnostic.spatial!;
    const view = spatial.views[0]!;
    const batch = view.batches?.find((b) => b.key.startsWith("skin/"));
    check(
      "32 independently posed skins share a color draw, spot shadow and one palette",
      individual.batches?.filter((b) => b.fallback === "skinning" && b.draws === 2).length === 32 &&
        view.batches?.length === 1 &&
        batch?.instances === 32 &&
        batch.draws === 2 &&
        view.instances === 32 &&
        individual.draws - view.draws === 62 &&
        view.triangles === individual.triangles &&
        spatial.paletteUploads === 1 &&
        spatial.paletteUploadBytes! > 0,
      {
        individual: individual.batches?.length,
        old: individual.draws,
        view,
        uploads: spatial.paletteUploads,
        bytes: spatial.paletteUploadBytes,
      },
    );
    compareLighting(
      "32 distinct Walk poses and lit normals match individual SkinnedMesh draws",
      packed,
      reference,
    );
    const point = (image: Uint8ClampedArray, i: number) => {
      const x = (i % 8) * 64,
        y = Math.floor(i / 8) * 64;
      for (let dy = 12; dy < 52; dy++)
        for (let dx = 12; dx < 52; dx++) {
          const at = ((y + dy) * 512 + x + dx) * 4;
          if (image[at]! > 36 && image[at + 4]! > 36 && image[at + 2048]! > 36)
            return { x: x + dx, y: y + dy };
        }
      throw new Error("actor " + i + " is absent from the individual reference");
    };
    const selected = [];
    for (let i = 0; i < actors.length; i++) {
      const { x, y } = point(reference.rgba, i);
      selected.push(await pick(s, x, y));
    }
    check(
      "the ID shader resolves every independently deformed actor",
      selected.join() === actors.join(),
      { selected, actors },
    );
    const stable = await capture(s);
    check("an unchanged pose reuses its texture", stable.diagnostic.spatial!.paletteUploads === 0, {
      uploads: stable.diagnostic.spatial!.paletteUploads,
    });
    world.add(actors[2]!, Outline3D, { color: 0xff00ff, widthPixels: 2 });
    checkOutline("skin", (await capture(s)).rgba, stable.rgba, 512, 2);
    world.remove(actors[2]!, Outline3D);
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const recovered = await capture(s);
    compareLighting("device recovery rebuilds the 32-row skin palette", recovered, packed);
    const landmark = point(reference.rgba, 10);
    check(
      "the rebuilt palette preserves the displayed owner",
      (await pick(s, landmark.x, landmark.y)) === actors[10],
      landmark,
    );
    const held = eye();
    world.add(held, RenderTarget2D, {
      texture: targetTexture(assets, "crowd"),
      width: 512,
      height: 256,
      everyFrames: 0,
    });
    await Effect.runPromise(assets.whenLoaded());
    const paired = await capture(s);
    const watched = actors[0]!;
    world.set(watched, ModelAnimation3D, { seconds: 0.25 });
    const changed = await capture(s, "batch-skin-changed");
    const update = changed.diagnostic.spatial!;
    let moving = 0,
      other = 0,
      px = -1,
      py = -1;
    for (let i = 0; i < changed.rgba.length; i += 4) {
      const x = (i / 4) % 512,
        y = Math.floor(i / 2048);
      if (x >= 64 || y >= 64) {
        if (Math.abs(changed.rgba[i]! - paired.rgba[i]!) > 2) other++;
      } else if (paired.rgba[i]! > 20 && changed.rgba[i] === 0) {
        moving++;
        px = x;
        py = y;
      }
    }
    check(
      "one changed actor uploads one palette row and moves only that silhouette",
      update.paletteUploads === 1 &&
        update.paletteUploadBytes === spatial.paletteUploadBytes! / 32 &&
        moving > 4 &&
        other === 0,
      {
        uploads: update.paletteUploads,
        bytes: update.paletteUploadBytes,
        all: spatial.paletteUploadBytes,
        moving,
        other,
      },
    );
    const old = render.targetViews.find((entry) => entry.view.camera === held)?.view;
    if (old?.kind !== "3d" || render.spatial.kind !== "rendered")
      throw new Error("missing held crowd view");
    const live = await pick(s, px, py);
    const frozen = await render.spatial.pick(old, px, py);
    check(
      "a frozen crowd holds the displayed joint row while the live limb moves",
      live === "miss" && frozen.kind === "hit" && frozen.entity === watched,
      { px, py, live, frozen: frozen.kind },
    );
    const wall = world.spawn();
    addTransform3D(world, wall, { z: -1, scaleX: 16, scaleY: 8 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(wall, Surface3D, { color: 0x999999 });
    const inspect = {
      pixel: {
        camera,
        world: "game",
        x: 248,
        y: 132,
        light: { domain: 0, entity: lamp },
        shadowMap: true,
      },
    } as const;
    const shadow = await capture(s, "batch-skin-shadow", inspect);
    for (const [i, actor] of actors.entries()) world.add(actor, Cutaway3D, { group: i + 1 });
    const shadowReference = await capture(s, "batch-skin-shadow-reference", inspect);
    const map = (image: typeof shadow) => {
      const sample = image.diagnostic.spatial!.views.find((v) => v.camera === camera)!.lighting!
        .pixel;
      if (sample?.status !== "measured" || !sample.shadowMap)
        throw new Error("missing sampled spotlight depth");
      return sample.shadowMap.faces[0]!;
    };
    const actualDepth = map(shadow),
      expectedDepth = map(shadowReference);
    const hits = actualDepth.filter((value) => value > 0).length;
    check(
      "the downsampled spotlight depth matches every individual-skin sample",
      hits > 10 &&
        actualDepth.length === expectedDepth.length &&
        actualDepth.every((value, i) => value === expectedDepth[i]),
      { hits, mismatch: actualDepth.findIndex((value, i) => value !== expectedDepth[i]) },
    );
    compareLighting(
      "instanced shadows reproduce all individual silhouettes",
      shadow,
      shadowReference,
    );
    world.set(camera, Environment3D, { shadows: false });
    const direct = await capture(s);
    let shaded = 0;
    for (let i = 0; i < direct.rgba.length; i += 4)
      if (direct.rgba[i]! > shadowReference.rgba[i]! + 10) shaded++;
    check("the crowd produces a visible projected shadow", shaded > 100, { shaded });
    for (const id of actors) world.remove(id, Cutaway3D);
    world.set(watched, Transform3D, { x: 300 });
    const culled = await capture(s);
    const current = culled.diagnostic.spatial!.views.find((v) => v.camera === camera)!;
    const second = point(reference.rgba, 1);
    check(
      "frustum compaction preserves the new first actor's original palette row",
      current.instances === 31 && (await pick(s, second.x, second.y)) === actors[1],
      { instances: current.instances },
    );
  } finally {
    s.dispose();
  }
}

/** A one-joint triangle alternates between the two halves of each 12-pixel cell. */
export async function skinOverflow() {
  const path = "stride.glb";
  const data = new Float32Array([
    -0.42, -0.35, 0, -0.03, -0.35, 0, -0.22, 0.35, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 1, 0,
    0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0.5, 0, 0,
  ]);
  const descriptor: ModelDescriptor3D = {
    version: 1,
    bufferBytes: data.byteLength,
    decodedBufferBytes: 132,
    scenes: ["Main"],
    defaultScene: "Main",
    materials: ["tile"],
    clips: [{ name: "move", duration: 1 }],
    nodeNames: ["body", "joint"],
    bounds: null,
    resources: [{ uri: "0.bin", path: path + ".parts/abcd/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scenes: [{ name: "Main", nodes: [0, 1] }],
      nodes: [{ mesh: 0, skin: 0, name: "body" }, { name: "joint" }],
      meshes: [
        {
          primitives: [
            { attributes: { POSITION: 0, NORMAL: 1, WEIGHTS_0: 2, JOINTS_0: 3 }, material: 0 },
          ],
        },
      ],
      materials: [{ name: "tile", extensions: { KHR_materials_unlit: {} } }],
      skins: [{ joints: [1] }],
      animations: [
        {
          name: "move",
          channels: [{ sampler: 0, target: { node: 1, path: "translation" } }],
          samplers: [{ input: 4, output: 5 }],
        },
      ],
      buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
      bufferViews: [{ buffer: 0, byteLength: data.byteLength }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: "VEC3",
          min: [-0.42, -0.35, 0],
          max: [-0.03, 0.35, 0],
        },
        { bufferView: 0, byteOffset: 36, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 0, byteOffset: 72, componentType: 5126, count: 3, type: "VEC4" },
        { bufferView: 0, byteOffset: 120, componentType: 5121, count: 3, type: "VEC4" },
        {
          bufferView: 0,
          byteOffset: 132,
          componentType: 5126,
          count: 2,
          type: "SCALAR",
          min: [0],
          max: [1],
        },
        { bufferView: 0, byteOffset: 140, componentType: 5126, count: 2, type: "VEC3" },
      ],
    },
  };
  const s = await makeApp(492, 300, {
    graphics3D: true,
    platform: {
      fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
      fetchBytes: () => Effect.succeed(new Uint8Array(data.buffer)),
    },
  });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 25 });
    const source = assets.asset("model3d", path);
    const actors = Array.from({ length: 1025 }, (_, i) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: (i % 41) - 20, y: 12 - Math.floor(i / 41) });
      world.add(id, Model3D, { source });
      world.add(id, ModelAnimation3D, {
        clip: "move",
        mode: "clamp",
        playing: false,
        seconds: i === 1024 ? 1 : i % 2,
      });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    const image = await capture(s, "batch-skin-overflow");
    const report = image.diagnostic.spatial!;
    const batches = report.views[0]!.batches!;
    const errors = [];
    for (let i = 0; i < actors.length; i++) {
      const x = (i % 41) * 12 + 6,
        y = Math.floor(i / 41) * 12 + 6;
      const offset = i === 1024 || i % 2 ? 3 : -3;
      if (rgb(image, x + offset, y)[0] < 0.5 || rgb(image, x - offset, y)[0] > 0.01) errors.push(i);
    }
    const last = actors[1024]!;
    const owner = await pick(s, 489, 294);
    check(
      "a second float palette starts at row zero and preserves all 1,025 poses and the final pick",
      batches.length === 2 &&
        batches.every((b) => b.draws === 1) &&
        batches[0]!.instances === 1024 &&
        batches[1]!.instances === 1 &&
        report.paletteUploads === 2 &&
        report.paletteUploadBytes === 1025 * 64 &&
        errors.length === 0 &&
        owner === last,
      {
        batches,
        uploads: report.paletteUploads,
        bytes: report.paletteUploadBytes,
        errors: errors.slice(0, 10),
        owner,
        last,
      },
    );
    world.set(last, ModelAnimation3D, { seconds: 0 });
    const changed = await capture(s);
    check(
      "editing the overflow actor writes a single row on its own page",
      changed.diagnostic.spatial!.paletteUploadBytes === 64 &&
        rgb(changed, 483, 294)[0] > 0.5 &&
        rgb(changed, 489, 294)[0] < 0.01 &&
        (await pick(s, 483, 294)) === last,
      { bytes: changed.diagnostic.spatial!.paletteUploadBytes },
    );
  } finally {
    s.dispose();
  }
}

export async function vertexCrowd() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const bake = await (await fetch("/fox.vat")).bytes();
  const s = await makeApp(256, 128, {
    graphics3D: "presentation",
    published,
    presentationEntities: 24,
    vertexAnimations: { "Fox.glb": bake },
  });
  const { render, assets } = s;
  const world = s.app.presentation;
  const images = new Set<number>();
  const stop = render.traceResources(({ owner, id, kind, resourceClass }) => {
    if (!owner?.startsWith("spatial.vat/") || resourceClass !== "texture") return;
    if (kind === "create") images.add(id);
    if (kind === "release" || kind === "loss") images.delete(id);
  });
  try {
    render.setQuality("high");
    s.world.remove(s.camera, Camera2D);
    function eye(z: number) {
      const id = world.spawn();
      addTransform3D(world, id, { z });
      world.add(id, Camera3D, { projection: "orthographic", height: 4, far: 40 });
      world.add(id, Environment3D, { toneMapping: "linear", shadowCache: false });
      return id;
    }
    const camera = eye(12);
    const ambient = world.spawn();
    addTransform3D(world, ambient);
    world.add(ambient, Light3D, { kind: "ambient", intensity: 0.85 });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { x: -2, y: 2, z: 6 });
    world.add(lamp, Light3D, {
      kind: "spot",
      range: 24,
      intensity: 90,
      angle: 1.15,
      castShadow: true,
      occlusion: "required",
    });
    const source = assets.asset("model3d", "Fox.glb");
    const actors = Array.from({ length: 8 }, (_, i) => {
      const id = world.spawn();
      addTransform3D(world, id, {
        x: 2 * (i % 4) - 3,
        y: 0.55 - 2 * Math.floor(i / 4),
        qy: Math.SQRT1_2,
        qw: Math.SQRT1_2,
        scaleX: 0.009,
        scaleY: 0.009,
        scaleZ: 0.009,
      });
      world.add(id, Model3D, { source, castShadow: true });
      world.add(id, ModelAnimation3D, {
        clip: i % 2 ? "Run" : "Walk",
        playing: false,
        seconds: i / 18,
      });
      world.add(id, VisibilityRange3D, { minimumDistance: 20 });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const reference = await capture(s, "batch-vat-live");
    for (const actor of actors) world.set(actor, VisibilityRange3D, { minimumDistance: 8 });
    const vat = await capture(s, "batch-vat");
    const report = vat.diagnostic.spatial!;
    const group = report.views[0]!.batches?.find((b) => b.key.startsWith("vat/"));
    check(
      "two baked clips in one distant group share a color pass, shadow and one immutable image",
      reference.diagnostic.spatial!.views[0]!.batches?.some((b) => b.key.startsWith("skin/")) ===
        true &&
        group?.instances === 8 &&
        group.draws === 2 &&
        report.paletteUploads === 0 &&
        images.size === 1,
      {
        reference: reference.diagnostic.spatial!.views[0]!.batches,
        group,
        uploads: report.paletteUploads,
        images: images.size,
      },
    );
    const compare = (name: string, actual: Uint8ClampedArray, expected: Uint8ClampedArray) => {
      let total = 0,
        large = 0,
        energy = 0;
      for (let i = 0; i < expected.length; i += 4) {
        let maximum = 0;
        for (let c = 0; c < 3; c++) {
          const delta = Math.abs(actual[i + c]! - expected[i + c]!);
          maximum = Math.max(maximum, delta);
          total += delta;
          energy += expected[i + c]!;
        }
        if (maximum > 10) large++;
      }
      check(name, energy > 100000 && large < 75 && total < energy * 0.02, { large, total, energy });
    };
    compare(
      "half-float animation tracks the live two-clip poses at interpolated times",
      vat.rgba,
      reference.rgba,
    );
    const selected = [];
    for (let i = 0; i < actors.length; i++) {
      let x = -1,
        y = -1;
      for (let j = 0; j < 64 * 64; j++) {
        const px = (i % 4) * 64 + (j % 64),
          py = Math.floor(i / 4) * 64 + Math.floor(j / 64);
        const pos = (py * 256 + px) * 4;
        if (reference.rgba[pos]! > 40 && vat.rgba[pos]! > 40) {
          x = px;
          y = py;
          break;
        }
      }
      selected.push(x < 0 ? "empty" : await pick(s, x, y, world));
    }
    check("the baked ID pass selects all eight owners", selected.join() === actors.join(), {
      selected,
      actors,
    });
    world.add(actors[2]!, Outline3D, { color: 0xff00ff, widthPixels: 2 });
    checkOutline("VAT", (await capture(s)).rgba, vat.rgba, 256, 2);
    world.remove(actors[2]!, Outline3D);
    const held = eye(12);
    world.add(held, RenderTarget2D, {
      texture: targetTexture(assets, "vat"),
      width: 256,
      height: 128,
      everyFrames: 0,
    });
    await Effect.runPromise(assets.whenLoaded());
    const paired = await capture(s);
    check(
      "multiple cameras borrow one image",
      images.size === 1 && paired.diagnostic.spatial!.paletteUploads === 0,
      { images: images.size },
    );
    world.set(actors[0]!, ModelAnimation3D, { seconds: 0.25 });
    const changed = await capture(s, "batch-vat-moved");
    let px = -1,
      py = -1,
      moving = 0,
      other = 0;
    for (let i = 0; i < changed.rgba.length; i += 4) {
      const x = (i / 4) % 256,
        y = Math.floor(i / 1024);
      if (x < 64 && y < 64) {
        if (vat.rgba[i]! > 32 && !changed.rgba[i]) {
          px = x;
          py = y;
          moving++;
        }
      } else if (changed.rgba[i] !== vat.rgba[i]) other++;
    }
    const update = changed.diagnostic.spatial!;
    const active = update.views.find((entry) => entry.camera === camera)!;
    const uploaded = active.batches?.find((b) => b.key.startsWith("vat/"))?.uploadedBytes;
    check(
      "advancing a single playhead rewrites only the instance stream",
      moving > 5 && !other && update.paletteUploads === 0 && !!uploaded && uploaded <= 8 * 9 * 4,
      { moving, other, uploaded, uploads: update.paletteUploads },
    );
    const old = render.targetViews.find((entry) => entry.view.camera === held)?.view;
    if (old?.kind !== "3d" || render.spatial.kind !== "rendered")
      throw new Error("missing held baked view");
    const current = await pick(s, px, py, world);
    const frozen = await render.spatial.pick(old, px, py);
    check(
      "a held picture keeps the original baked clip time",
      current === "miss" && frozen.kind === "hit" && frozen.entity === actors[0],
      { px, py, current, held: frozen.kind },
    );
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const recovered = await capture(s);
    compareLighting("device recovery rebuilds the immutable VAT image", recovered, changed);
    const wall = world.spawn();
    addTransform3D(world, wall, { z: -1, scaleX: 8, scaleY: 4 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(wall, Surface3D, { color: 0xbcbcbc });
    const shadow = await capture(s, "batch-vat-shadow");
    world.set(camera, Environment3D, { shadows: false });
    const direct = await capture(s);
    let shade = 0;
    for (let i = 0; i < direct.rgba.length; i += 4)
      if (direct.rgba[i]! > shadow.rgba[i]! + 10) shade++;
    check("the vertex texture deforms the projected silhouettes", shade > 100, { shade });
    world.set(camera, Environment3D, { shadows: true });
    world.set(camera, Transform3D, { z: 4 });
    const close = await capture(s);
    const near = close.diagnostic.spatial!;
    check(
      "a near camera resumes live skinning",
      near.views
        .find((v) => v.camera === camera)
        ?.batches?.some((b) => b.key.startsWith("skin/")) === true && near.paletteUploads === 1,
      { batches: near.views.map((v) => v.batches), uploads: near.paletteUploads },
    );
    compare("baked shadows match the near live reference", shadow.rgba, close.rgba);
    world.set(held, RenderTarget2D, { everyFrames: 1 });
    const split = (await capture(s)).diagnostic.spatial!;
    check(
      "near and distant cameras keep independent live and baked submissions",
      split.views
        .find((v) => v.camera === camera)
        ?.batches?.some((b) => b.key.startsWith("skin/") && b.instances === 8) === true &&
        split.views
          .find((v) => v.camera === held)
          ?.batches?.some((b) => b.key.startsWith("vat/") && b.instances === 8) === true &&
        split.paletteUploads === 0 &&
        images.size === 1,
      {
        batches: split.views.map((v) => v.batches),
        uploads: split.paletteUploads,
        images: images.size,
      },
    );
    world.set(camera, Transform3D, { z: 12 });
    world.set(actors[1]!, ModelAnimation3D, { clip: "Survey" });
    const mixed = (await capture(s)).diagnostic.spatial!.views.find((v) => v.camera === camera)!;
    check(
      "an unbaked clip falls back independently",
      mixed.batches?.some((b) => b.key.startsWith("vat/") && b.instances === 7) === true &&
        mixed.batches.some((b) => b.fallback === "skinning"),
      { batches: mixed.batches },
    );
    for (const id of actors) world.destroyImmediate(id);
    const empty = await capture(s);
    check(
      "refreshing the last held picture releases its vertex texture",
      images.size === 0 &&
        empty.diagnostic.spatial!.views.every(
          (v) => v.batches?.every((b) => !b.key.startsWith("vat/")) ?? true,
        ),
      { images: images.size },
    );
    world.destroyImmediate(held);
  } finally {
    stop();
    s.dispose();
  }
}
