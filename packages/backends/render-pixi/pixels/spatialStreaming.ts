import { DataReader, type AssetRegistry } from "@takten/assets";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { FRAME_ORDER } from "@takten/core";
import { entitySlot, NULL_ENTITY, type EntityId } from "@takten/ecs";
import {
  Cutaway3D,
  Environment3D,
  Interior3D,
  Light3D,
  Model3D,
  Primitive3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
  readTerrain,
  replaceTerrainSource,
  terrainSource,
} from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { downloadError } from "@takten/platform";
import { Render, RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import type { PixiRender } from "../src/index";
import { check } from "./report";
import { BACKEND, fetchFile, makeApp } from "./scene";

const width = 1280;
const height = 720;
const paint = "bank.srgba.png";
const exactPath = "grove.glb";
const basePath = "grove.lod";
const plots = [-7.5, -4.25, 1.25, 4.5].flatMap((x) => [-3.5, 0.5].map((y) => ({ x, y })));
type Bytes = Uint8Array | Uint8ClampedArray;

function difference(a: Bytes, b: Bytes) {
  if (a.length !== width * height * 4 || b.length !== a.length)
    throw new Error("Incomplete raster");
  let max = 0;
  let pixels = 0;
  for (let i = 0; i < a.length; i += 4) {
    let error = 0;
    for (let c = i; c < i + 4; c++) error = Math.max(error, Math.abs(a[c]! - b[c]!));
    if (error) pixels++;
    max = Math.max(max, error);
  }
  return { max, pixels };
}

function owner(id: EntityId) {
  return 0x20000 + entitySlot(id);
}

function idAt(ids: Bytes, x: number, y: number) {
  const i = 4 * (y * width + x);
  return (ids[i]! << 16) | (ids[i + 1]! << 8) | ids[i + 2]!;
}

// The source consists of two coplanar unit squares per plot. Their union is
// independent of triangulation, so the projected bounds have an exact oracle.
function bankCoverage(ids: Bytes, plants: EntityId[], shift: number) {
  const expected = new Uint32Array(width * height);
  const owners = new Set(plants.map(owner));
  for (const [i, { x, y }] of plots.entries()) {
    for (const offset of [0, 2]) {
      const left = 640 + 80 * (x + offset + shift);
      const top = 360 - 80 * (y + offset + 1);
      for (let row = top; row < top + 80; row++) {
        const start = row * width + left;
        expected.fill(owner(plants[i]!), start, start + 80);
      }
    }
  }
  let different = 0;
  for (let i = 0; i < expected.length; i++) {
    const actual = idAt(ids, i % width, Math.floor(i / width));
    if (expected[i] !== (owners.has(actual) ? actual : 0)) different++;
  }
  return different;
}

function terrain(elevation: number) {
  const heights = Array.from({ length: 45 }, (_, i) => (Math.floor(i / 5) === 4 ? elevation : 0));
  return { columns: 8, rows: 4, width: 16, depth: 9, heights };
}

function deliveries(published: PublishedAssets) {
  const requested = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let exactReads = 0;
  let shift = 0;
  let sheet = Promise.resolve(published.files[paint]!);
  let imageRead = Promise.withResolvers<void>();
  const failure = (cause: unknown) => downloadError("network", String(cause), { cause });
  return {
    requested: requested.promise,
    resume: resume.resolve,
    get exactReads() {
      return exactReads;
    },
    get readingImage() {
      return imageRead.promise;
    },
    revise(x: number, next: Promise<string>) {
      shift = x;
      sheet = next;
      imageRead = Promise.withResolvers<void>();
    },
    platform: {
      fetchText(path: string) {
        const offset = shift;
        return Effect.tryPromise({
          try: async () => {
            if (path === published.files[exactPath] && ++exactReads === 1) {
              requested.resolve();
              await resume.promise;
            }
            const text = await (await fetchFile(path)).text();
            if (!offset) return text;
            const model = JSON.parse(text);
            const scene = model.gltf.scenes[model.scenes.indexOf("Bank")];
            const root = model.gltf.nodes[scene.nodes[0]];
            root.translation = [offset, 0, 0];
            // A published file can include an auxiliary scene with no renderable meshes.
            model.scenes.push("Markers");
            model.gltf.scenes.push({ name: "Markers" });
            return JSON.stringify(model);
          },
          catch: failure,
        });
      },
      fetchBytes(path: string) {
        const file = path === published.files[paint] ? sheet : path;
        if (file === sheet) imageRead.resolve();
        return Effect.tryPromise({
          try: async () => (await fetchFile(await file)).bytes(),
          catch: failure,
        });
      },
    },
  };
}

export async function spatialStreaming() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const delivery = deliveries(published);
  const original = terrain(0);
  let depth = false;
  let heldDepth: number;
  let heldColor: number;
  const s = await makeApp(width, height, {
    graphics3D: "presentation",
    presentationEntities: 64,
    aa: "off",
    deband: false,
    published,
    platform: delivery.platform,
    terrain: { bank: original },
    residency: {
      maxLoads: 1,
      maxSourceBytes: 65536,
      maxDeviceBytes: 65536,
      maxStagingBytes: 65536,
      uploadBytesPerFrame: 4096,
      idleFrames: 0,
      maxDormantActors: 0,
    },
    plugins: [
      {
        name: "stream-depth",
        build(builder) {
          builder.presentationFrame(
            "stream-depth",
            (app) => () => {
              const render = app.get(Render);
              render.setViews(
                render.views,
                render.targetViews.map((target) => {
                  if (target.view.kind !== "3d" || target.texture === heldColor) return target;
                  if (!depth && target.texture !== heldDepth) return target;
                  return { ...target, view: { ...target.view, debugView: "linearDepth" } };
                }),
              );
            },
            FRAME_ORDER.views + 1,
          );
        },
      },
    ],
  });
  const { app, assets, render } = s;
  const { spatial } = render;
  const world = app.presentation;
  const registry = assets as AssetRegistry;
  const diagnostic = render as PixiRender;
  const allocations = new Map<number, number>();
  let liveBytes = 0;
  let peakBytes = 0;
  const stop = render.traceResources(({ owner, id, bytes, kind }) => {
    if (!owner.startsWith("spatial.model:")) return;
    if (kind === "create") {
      allocations.set(id, bytes);
      liveBytes += bytes;
      peakBytes = Math.max(peakBytes, liveBytes);
    } else if (kind === "release" || kind === "loss") {
      if (!allocations.delete(id)) throw new Error("Unknown model allocation " + id);
      liveBytes -= bytes;
    }
  });
  const all: EntityId[] = [];
  const spawn = () => {
    const id = world.spawn();
    all.push(id);
    return id;
  };
  try {
    if (spatial.kind !== "rendered") throw new Error("Missing spatial renderer");
    s.world.remove(s.camera, Camera2D);
    render.setQuality("low");
    const camera = (name: string, reverse = false) => {
      const eye = spawn();
      const texture = targetTexture(assets, name);
      addTransform3D(world, eye, reverse ? { z: -1.5, qy: 1, qw: 0 } : { z: 7 });
      world.add(eye, Camera3D, { projection: "orthographic", height: 9, near: 0.125, far: 16 });
      world.add(eye, RenderTarget2D, { texture, width, height });
      world.add(eye, Environment3D, { toneMapping: "linear", shadowCache: false });
      return { eye, texture };
    };
    const outside = camera("outside");
    const inside = camera("inside", true);
    const held = camera("held");
    const heldZ = camera("held-depth");
    heldDepth = heldZ.texture;
    heldColor = held.texture;
    const sun = spawn();
    addTransform3D(world, sun, {
      x: -4,
      z: 8,
      qy: -Math.sin(Math.PI / 12),
      qw: Math.cos(Math.PI / 12),
    });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: Math.PI,
      castShadow: true,
      lowShadow: true,
      shadowCascades: 1,
      shadowSize: 24,
    });
    // Nine 960-triangle markers per map. The last is outside the left edge,
    // but its shadow still reaches the sunlit bank.
    const markers = Array.from({ length: 9 }, (_, i) => {
      const id = spawn();
      addTransform3D(world, id, {
        x: i < 8 ? 2 * i - 7 : -8.5,
        y: 4.05,
        z: 0,
        scaleX: 0.5,
        scaleY: 0.5,
        scaleZ: 0.5,
      });
      world.add(id, Primitive3D, { kind: "sphere", castShadow: true });
      return id;
    });
    const tiles: EntityId[] = [];
    for (const x of [0, 4]) {
      for (const z of [0, 2]) {
        const id = spawn();
        tiles.push(id);
        addTransform3D(world, id, { z: -3, qx: Math.SQRT1_2, qw: Math.SQRT1_2 });
        world.add(id, Terrain3D, {
          source: "bank",
          x,
          z,
          endX: x + 4,
          endZ: z + 2,
          stride: x === 0 && z === 0 ? 2 : 1,
          receiveShadow: true,
        });
        world.add(id, Surface3D, { color: 0x808080 });
      }
    }
    const zone = spawn();
    addTransform3D(world, zone, { scaleX: 2, scaleY: 2, scaleZ: 4 });
    const walls: EntityId[] = [];
    const wall = (x: number, y: number, z: number) => {
      const id = spawn();
      walls.push(id);
      addTransform3D(world, id, {
        x,
        y,
        z,
        scaleX: x ? 0.125 : 2.125,
        scaleY: y ? 0.125 : 2.125,
        scaleZ: z ? 0.125 : 4.125,
      });
      world.add(id, Primitive3D);
      world.add(id, Surface3D, { kind: "basic", color: 0x9c4c21 });
      return id;
    };
    const front = wall(0, 0, 2);
    world.add(zone, Interior3D, {
      left: wall(-1, 0, 0),
      right: wall(1, 0, 0),
      bottom: wall(0, -1, 0),
      top: wall(0, 1, 0),
      back: wall(0, 0, -2),
      front,
    });
    const prop = spawn();
    addTransform3D(world, prop, { scaleX: 0.75, scaleY: 0.75, scaleZ: 0.75 });
    world.add(prop, Primitive3D);
    world.add(prop, Surface3D, { kind: "basic", color: 0x2266ff });
    world.add(prop, VisibilityRange3D, { zone });
    const lamp = spawn();
    addTransform3D(world, lamp);
    world.add(lamp, Light3D, { kind: "point", range: 0.5 });
    world.add(lamp, VisibilityRange3D, { zone });
    const base = assets.asset("model3d", basePath);
    const exact = assets.declare("model3d", exactPath);
    const texture = assets.texture(paint);
    const plants = plots.map(({ x, y }) => {
      const id = spawn();
      addTransform3D(world, id, { x, y });
      world.add(id, Model3D, { source: exact, scene: "Bank", castShadow: true });
      world.add(id, Surface3D, {
        kind: "basic",
        texture,
        slot: "material_4",
        side: "double",
        alphaMode: "mask",
      });
      world.add(id, VisibilityRange3D, { base, deviation: 0.01, tolerance: 1, hysteresis: 0 });
      return id;
    });
    world.flush();
    await Effect.runPromise(
      assets.whenLoaded([base, texture, outside.texture, inside.texture, heldColor, heldDepth]),
    );

    const view = (target: number) => {
      const current = render.displayedTarget(target);
      if (current?.kind !== "3d") throw new Error("Missing displayed target " + target);
      return current;
    };
    const raster = (handle: number) => {
      const target = s.pixi.textureOf(handle)!;
      return s.pixi.renderer()!.extract.pixels({ target }).pixels;
    };
    const ids = async (handle: number) => {
      const result = await diagnostic.readSpatialIds(view(handle), handle);
      if (result.width !== width || result.height !== height)
        throw new Error("Incorrect spatial raster size");
      return result.rgba;
    };
    let shadowPeak = 0;
    const frame = () => {
      render.requestFrameDiagnostic(undefined, {});
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      const scene = report.spatial!;
      if (report.backend !== BACKEND || report.tier !== "low")
        throw new Error("Unexpected streaming profile");
      let shadowTriangles = 0;
      for (const item of scene.views) {
        if (!item.refreshed) continue;
        const count = item.lighting?.cost.shadowTriangles;
        if (count === undefined || count === 0)
          throw new Error("Missing submitted shadow triangles");
        shadowTriangles += count;
      }
      shadowPeak = Math.max(shadowPeak, shadowTriangles);
      return {
        outside: scene.views.find((item) => item.target === outside.texture)!,
        inside: scene.views.find((item) => item.target === inside.texture)!,
        held: scene.views.find((item) => item.target === heldColor)!,
        generation: report.resources!.deviceGeneration,
        storage: scene.modelResidency!,
        liveBytes,
      };
    };
    const capture = async () => {
      depth = false;
      const work = frame();
      const color = raster(outside.texture);
      const reverse = raster(inside.texture);
      const fixed = raster(heldColor);
      const fixedDepth = raster(heldDepth);
      const frontIds = await ids(outside.texture);
      const backIds = await ids(inside.texture);
      const heldIds = await ids(heldColor);
      depth = true;
      frame();
      const frontDepth = raster(outside.texture);
      const backDepth = raster(inside.texture);
      depth = false;
      return {
        work,
        outside: { color, depth: frontDepth, ids: frontIds },
        inside: { color: reverse, depth: backDepth, ids: backIds },
        held: { color: fixed, depth: fixedDepth, ids: heldIds },
      };
    };
    type Picture = Awaited<ReturnType<typeof capture>>;
    const compare = (name: string, picture: Picture["outside"], reference: Picture["outside"]) => {
      const color = difference(picture.color, reference.color);
      const z = difference(picture.depth, reference.depth);
      const identity = difference(picture.ids, reference.ids);
      check(name, color.max <= 1 && z.max === 0 && identity.max === 0, { color, z, identity });
    };
    const individual = (enabled: boolean) => {
      // Every camera includes all layers. Distinct layers prevent instancing
      // while preserving all materials, levels, lights, clocks and transforms.
      for (const [i, id] of plants.entries())
        world.setField(id, Model3D, "layer", enabled ? i + 1 : 0);
      for (const [i, id] of walls.entries())
        world.setField(id, Primitive3D, "layer", enabled ? i + 10 : 0);
      for (const [i, id] of markers.entries())
        world.setField(id, Primitive3D, "layer", enabled ? i + 16 : 0);
      for (const id of [prop, lamp])
        world.setField(id, VisibilityRange3D, "zone", enabled ? NULL_ENTITY : zone);
    };
    const threshold = (tolerance: number) => {
      for (const id of plants) world.setField(id, VisibilityRange3D, "tolerance", tolerance);
    };
    const heldCadence = (everyFrames: number) => {
      for (const { eye } of [held, heldZ])
        world.setField(eye, RenderTarget2D, "everyFrames", everyFrames);
    };
    const periodic = (waiting: boolean) => {
      frame();
      const current = view(outside.texture);
      const color = raster(outside.texture);
      const reads = delivery.exactReads;
      for (const { eye } of [outside, inside])
        world.setField(eye, RenderTarget2D, "everyFrames", 4);
      if (!waiting) assets.release([base, exact]);
      const skips = Array.from({ length: 3 }, () => {
        const { outside: front, inside: rear, storage } = frame();
        return {
          same: current === view(outside.texture),
          idle: !front.refreshed && !rear.refreshed && !front.draws && !rear.draws,
          state: assets.status(exact).state,
          active: storage.activeLoads,
        };
      });
      const due = frame().outside;
      const levels = due.selection!.levels;
      check(
        waiting
          ? "periodic views keep a pending refinement alive across three skipped frames"
          : "periodic views retain the exact level with a zero dormant actor budget",
        skips.every(
          (skip) =>
            skip.same &&
            skip.idle &&
            skip.state === (waiting ? "pending" : "loaded") &&
            skip.active === Number(waiting),
        ) &&
          due.refreshed &&
          current !== view(outside.texture) &&
          levels.length === plants.length &&
          levels.every((level) => level.displayed === (waiting ? base : exact)) &&
          delivery.exactReads === reads &&
          difference(color, raster(outside.texture)).pixels === 0,
        { skips, levels, reads, exactReads: delivery.exactReads },
      );
      for (const { eye } of [outside, inside])
        world.setField(eye, RenderTarget2D, "everyFrames", 1);
    };
    // Load the public depth diagnostic before freezing the first target.
    frame();
    while (render.pending) {
      await new Promise(requestAnimationFrame);
      frame();
    }
    const initial = await capture();
    heldCadence(0);
    compare(
      "the held picture starts with the same color, depth and IDs",
      initial.held,
      initial.outside,
    );
    let frozen = initial.held;
    let opening = false;
    let shift = 0;
    const verify = async (name: string, displayed: number, waiting = false) => {
      let first: Picture | undefined;
      for (const order of [-1, 1]) {
        const label = name + (order === -1 ? " exterior first" : " interior first");
        world.setField(outside.eye, Camera3D, "order", order);
        const picture = await capture();
        const active = render.targetViews.filter(
          (t) => t.texture === outside.texture || t.texture === inside.texture,
        );
        individual(true);
        const reference = await capture();
        individual(false);
        const { work } = picture;
        const front = work.outside;
        const rear = work.inside;
        const hidden = front.selection!.hiddenInteriors;
        const light = (item: typeof front) =>
          item.lighting!.lights.find((row) => row.entity === lamp)?.decision;
        const expected = waiting ? exact : displayed;
        const level = (item: typeof front) =>
          item.selection!.levels.length === plants.length &&
          item.selection!.levels.every(
            (row) =>
              row.displayed === displayed &&
              row.requested === expected &&
              (waiting ? row.excessPx > 0 && !!row.fallback : row.excessPx === 0),
          );
        const triangles = [front, rear].map((row) => row.lighting!.cost.shadowTriangles);
        const ungrouped = [reference.work.outside, reference.work.inside].map(
          (row) => row.lighting!.cost.shadowTriangles,
        );
        const counts = [front, rear].map((row) => row.draws);
        const uncapped = [reference.work.outside, reference.work.inside].map((row) => row.draws);
        const bank = bankCoverage(picture.outside.ids, plants, shift);
        const terrainOwners = new Set(tiles.map(owner));
        let seamGaps = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = y * width + x;
            const id = idAt(picture.outside.ids, x, y);
            if (!id || !picture.outside.depth[4 * i]) seamGaps++;
            if (x >= 638 && x <= 641 && (y < 220 || y >= 500) && !terrainOwners.has(id)) seamGaps++;
          }
        }
        check(
          label + " admits complete levels, visible room members and the full low-tier shadow pass",
          active[0]!.texture === (order === -1 ? outside.texture : inside.texture) &&
            !work.held.refreshed &&
            work.held.draws === 0 &&
            hidden === Number(!opening) &&
            !rear.selection!.hiddenInteriors &&
            light(front) === (opening ? "admitted" : "interior") &&
            light(rear) === "admitted" &&
            idAt(picture.outside.ids, 640, 360) === owner(opening ? prop : walls[0]!) &&
            idAt(picture.inside.ids, 640, 360) === owner(prop) &&
            bank === 0 &&
            seamGaps === 0 &&
            level(front) &&
            level(rear) &&
            level(reference.work.outside) &&
            level(reference.work.inside) &&
            triangles.every(
              (value, i) =>
                value === ungrouped[i] &&
                value === 9 * 960 + (displayed === base ? 4 : 6) * plants.length,
            ) &&
            front.draws < reference.work.outside.draws &&
            rear.draws < reference.work.inside.draws,
          {
            hidden,
            inside: rear.selection!.hiddenInteriors,
            lights: [light(front), light(rear)],
            bank,
            seamGaps,
            center: [idAt(picture.outside.ids, 640, 360), idAt(picture.inside.ids, 640, 360)],
            expected: [owner(opening ? prop : walls[0]!), owner(prop)],
            displayed,
            requested: expected,
            levels: [front.selection!.levels[0], rear.selection!.levels[0]],
            triangles,
            ungrouped,
            counts,
            uncapped,
            instances: [front.instances, rear.instances],
            held: work.held.refreshed,
          },
        );
        compare(
          label + " exterior agrees with individual draws",
          picture.outside,
          reference.outside,
        );
        compare(label + " interior agrees with individual draws", picture.inside, reference.inside);
        compare(label + " retains the original target", picture.held, frozen);
        if (first) {
          compare(
            name + " keeps the exterior independent of camera order",
            picture.outside,
            first.outside,
          );
          compare(
            name + " keeps the interior independent of camera order",
            picture.inside,
            first.inside,
          );
        } else first = picture;
      }
      return first!;
    };
    const coarse = await verify("resident", base);
    const blocker = markers.at(-1)!;
    world.setField(blocker, Primitive3D, "castShadow", false);
    frame();
    const unshadowed = raster(outside.texture);
    world.setField(blocker, Primitive3D, "castShadow", true);
    const nearEdge = difference(unshadowed, coarse.outside.color);
    check("an offscreen caster darkens the visible terrain", nearEdge.pixels > 0, nearEdge);
    threshold(0.5);
    frame();
    await delivery.requested;
    const pending = await verify("delayed", base, true);
    compare("requesting refinement keeps the resident coverage", pending.outside, coarse.outside);
    periodic(true);
    delivery.resume();
    await Effect.runPromise(assets.whenLoaded([exact]));
    const refined = await verify("refined", exact);
    periodic(false);
    const storage = refined.work.storage;
    check(
      "one shared copy of both complete levels agrees with the device allocation ledger",
      refined.work.liveBytes > 0 &&
        refined.work.liveBytes === storage.estimatedDevice.resident &&
        !storage.estimatedDevice.reserved &&
        !storage.source.reserved &&
        !storage.staging.reserved &&
        !storage.source.retiring &&
        !storage.estimatedDevice.retiring,
      { ledger: refined.work.liveBytes, storage },
    );
    check(
      "the independent exact squares and the certified level agree at all 921,600 pixels",
      delivery.exactReads === 1 &&
        bankCoverage(refined.outside.ids, plants, 0) === 0 &&
        difference(coarse.outside.ids, refined.outside.ids).pixels === 0 &&
        difference(coarse.outside.depth, refined.outside.depth).pixels === 0,
      {
        reads: delivery.exactReads,
        resolution: [width, height],
        projectedLimit: (0.01 * height) / 9,
      },
    );
    world.add(front, Cutaway3D, { group: 1, mode: "clip", feather: 0 });
    spatial.setCutaway(
      { world: "presentation", entity: outside.eye, seat: 0, destination: outside.texture },
      { at: { x: 0, y: 0, z: 0 }, groups: 1, radiusPixels: 48, fadeSeconds: 0 },
    );
    opening = true;
    const cut = await verify("cutaway", exact);
    compare("the exterior cutaway preserves the interior picture", cut.inside, refined.inside);
    spatial.setCutaway({
      world: "presentation",
      entity: outside.eye,
      seat: 0,
      destination: outside.texture,
    });
    opening = false;
    world.remove(front, Cutaway3D);
    const previous = await capture();

    const models = [
      { asset: "model3d", path: exactPath },
      { asset: "model3d", path: basePath },
    ];
    const images = [{ asset: "texture", path: paint }];
    const events: string[] = [];
    const next = published.files["next-bank.srgba.png"]!;
    const replacement = (
      revision: string,
      options: {
        file?: Promise<string>;
        roots?: typeof models;
        brokenSeam?: boolean;
      } = {},
    ) => {
      const status = Promise.withResolvers<string>();
      delivery.revise(0.125, options.file ?? Promise.resolve(next));
      const candidate = terrain(0.5);
      if (options.brokenSeam) candidate.heights.pop();
      const notify = (value: string) => {
        events.push(revision + " " + value);
        status.resolve(value);
      };
      if (
        !registry.reloadGroup(
          { id: "bank", revision, roots: options.roots ?? [...models, ...images] },
          {
            ready: () => notify("ready"),
            commit() {
              const field = readTerrain(new DataReader(candidate, "bank.terrain.json"));
              replaceTerrainSource(app, "bank", field);
              notify("committed");
              return true;
            },
            failed: (error) => notify(error.message),
            cancelled: () => notify("cancelled"),
          },
        )
      )
        throw new Error("No installed bank group");
      return status.promise;
    };
    const descriptor = spatial.model(exact);
    const originalTexture = s.pixi.textureOf(texture);
    const delayed = Promise.withResolvers<string>();
    const late = replacement("late", { file: delayed.promise });
    await delivery.readingImage;
    const waiting = await capture();
    const previousPick = await spatial.pick(view(heldColor), 80, 600);
    check(
      "the held target still picks its original level while the new image is pending",
      previousPick.kind === "hit" && previousPick.entity === plants[0],
      { pick: previousPick.kind, expected: plants[0] },
    );
    compare(
      "a missing texture leaves the previous exterior intact",
      waiting.outside,
      previous.outside,
    );
    compare(
      "a missing texture leaves the previous interior intact",
      waiting.inside,
      previous.inside,
    );
    const errors = ringSink();
    configureLogging({ level: "warning", sinks: [errors] });
    try {
      const failure = await replacement("damaged", {
        file: Promise.resolve(published.files["bad-bank.srgba.png"]!),
      });
      delayed.resolve(next);
      const abandoned = await late;
      const staged = await replacement("seam", { brokenSeam: true });
      const unchanged = await capture();
      const reports = errors.records().map((record) => String(record.properties.error));
      check(
        "failed image and boundary validation reject both revisions and the superseded result",
        abandoned === "cancelled" &&
          failure.includes("bank@damaged") &&
          failure.includes(paint) &&
          staged === "ready" &&
          reports.length === 2 &&
          reports[1]!.includes("bank@seam") &&
          reports[1]!.includes("bank.terrain.json") &&
          !reports[1]!.includes("model3d") &&
          spatial.model(exact) === descriptor &&
          s.pixi.textureOf(texture) === originalTexture &&
          terrainSource(app, "bank") === original,
        { events, reports },
      );
      compare("failed revisions retain every exterior sample", unchanged.outside, previous.outside);
      compare("failed revisions retain every interior sample", unchanged.inside, previous.inside);
      compare("the failed replacement preserves the frozen target", unchanged.held, frozen);
    } finally {
      configureLogging({ level: "warning" });
    }
    const prepared = await replacement("new");
    if (prepared !== "ready") throw new Error(prepared);
    const pick = spatial.pick(view(outside.texture), 80, 600);
    const promoted = await capture();
    const stale = await pick;
    const heldPick = await spatial.pick(view(heldColor), 80, 600);
    shift = 0.125;
    const oldSample = previous.outside.color.slice(4 * (600 * width + 80), 4 * (600 * width + 81));
    const newSample = promoted.outside.color.slice(4 * (600 * width + 80), 4 * (600 * width + 81));
    const edge = 4 * (60 * width + 640);
    check(
      "one frame publishes the model, texture and four new edges while reads of retired sources go stale",
      stale.kind === "stale" &&
        heldPick.kind === "stale" &&
        events.filter((item) => item.endsWith("committed")).join() === "new committed" &&
        oldSample[0]! > 200 &&
        newSample[1]! > 200 &&
        oldSample[1]! < 30 &&
        newSample[0]! < 30 &&
        previous.outside.depth[edge]! > promoted.outside.depth[edge]! &&
        bankCoverage(promoted.outside.ids, plants, shift) === 0 &&
        spatial.model(exact) !== descriptor &&
        s.pixi.textureOf(texture) !== originalTexture &&
        promoted.work.storage.source.retiring > 0,
      {
        events,
        oldSample,
        newSample,
        seamDepth: [previous.outside.depth[edge], promoted.outside.depth[edge]],
        pick: stale.kind,
        held: heldPick.kind,
        storage: promoted.work.storage,
      },
    );
    compare(
      "publication leaves the frozen picture eligible for original coverage inspection",
      promoted.held,
      frozen,
    );
    const installed = await verify("published", exact);
    compare(
      "the first published exterior has complete coverage",
      promoted.outside,
      installed.outside,
    );
    compare(
      "the first published interior has complete coverage",
      promoted.inside,
      installed.inside,
    );
    const replacementModel = spatial.model(exact);
    const emptyScene = await Effect.runPromise(
      render
        .prepare({
          variants: [
            {
              kind: "model",
              id: "markers",
              revision: "new",
              path: exactPath,
              scene: "Markers",
              passes: ["color"],
            },
          ],
        })
        .pipe(Effect.flip, Effect.scoped),
    );
    check(
      "an auxiliary scene can ship with the bank but cannot qualify a drawable variant",
      emptyScene._tag === "PreparationFailure" &&
        emptyScene.subject === "markers" &&
        emptyScene.detail.includes("no drawable surface"),
      emptyScene.message,
    );
    // Race one already staged pair and one unfinished image against the same loss.
    const restoring = await replacement("lost", { roots: models });
    if (restoring !== "ready") throw new Error(restoring);
    const lateImage = Promise.withResolvers<string>();
    const interrupted = replacement("in-flight", { file: lateImage.promise, roots: images });
    await delivery.readingImage;
    const priorView = view(outside.texture);
    await s.loseGpu();
    // Before any post-loss draw the renderer must discard old device work.
    const oldRead = await spatial.pick(priorView, 80, 600);
    lateImage.resolve(published.files[paint]!);
    const result = await interrupted;
    check(
      "an image delivered after device replacement cannot revive its pending group",
      result === "cancelled" && events.includes("in-flight cancelled"),
      { events },
    );
    world.setField(heldZ.eye, RenderTarget2D, "everyFrames", 1);
    const first = frame();
    const restored = raster(outside.texture);
    while (render.pending) {
      await new Promise(requestAnimationFrame);
      frame();
    }
    const after = await capture();
    check(
      "device loss cancels a staged group and refreshes the frozen view from the committed revision",
      oldRead.kind === "unavailable" &&
        first.generation !== installed.work.generation &&
        events.includes("lost cancelled") &&
        spatial.model(exact) === replacementModel &&
        first.held.refreshed &&
        after.work.storage.source.retiring === 0 &&
        difference(restored, installed.outside.color).max <= 1,
      {
        events,
        oldRead: oldRead.kind,
        generations: [installed.work.generation, first.generation],
        first: difference(restored, installed.outside.color),
        storage: after.work.storage,
      },
    );
    frozen = after.held;
    compare(
      "the recovered hold contains the last committed color, depth and identities",
      frozen,
      installed.outside,
    );
    heldCadence(0);
    const recovered = await verify("recovered", exact);
    compare(
      "the recovered exterior agrees with its last committed sample",
      recovered.outside,
      installed.outside,
    );
    compare(
      "the recovered interior agrees with its last committed sample",
      recovered.inside,
      installed.inside,
    );
    check(
      "the low 1280 by 720 profile stays under 35,000 triangles with all four shadow maps refreshed",
      shadowPeak === 4 * (9 * 960 + plants.length * 6) && shadowPeak <= 35000,
      { shadowPeak },
    );
    for (const id of all) world.destroyImmediate(id);
    assets.release([exact, base, texture]);
    frame();
    frame();
    assets.releaseUnused(0);
    const released = frame().storage;
    const empty = (space: typeof released.source) =>
      space.resident + space.reserved + space.retiring === 0 &&
      space.released > 0 &&
      space.peak <= space.limit;
    check(
      "all model generations retire after the final target and pick, within each measured budget",
      empty(released.source) &&
        empty(released.estimatedDevice) &&
        !allocations.size &&
        !liveBytes &&
        peakBytes === released.estimatedDevice.peak &&
        !released.activeLoads &&
        !released.queuedLoads &&
        !released.staging.reserved &&
        released.staging.peak <= released.staging.limit &&
        released.upload.peak <= released.upload.limit &&
        released.peakLoads === 1 &&
        assets.status(texture).state === "released",
      { released, peakBytes, liveBytes },
    );
  } finally {
    stop();
    delivery.resume();
    s.dispose();
  }
}
