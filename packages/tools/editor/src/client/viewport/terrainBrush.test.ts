import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { authoring as cameraAuthoring } from "@takten/camera/authoring";
import { EditSession, projectCommands } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  graphics3D,
  sampleDrawable3D,
  Terrain3D,
  terrainDensity,
  terrainSource,
} from "@takten/graphics3d";
import {
  authoring as spatialAuthoring,
  terrainKind,
  terrainOf,
} from "@takten/graphics3d/authoring";
import { affine3D, heightfieldAt, heightfieldMesh } from "@takten/math";
import { scatterSurface } from "@takten/procgen";
import { headlessRender, project3D, view3D, type View3D } from "@takten/render";
import { ComponentRegistry, decodeDocument, resolveDocument } from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, currentTransform3D, transformPlugin } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  Group,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Vector3,
} from "three";

import { Store } from "../store";
import { AppDataFiles } from "./dataFiles";
import type { EditView } from "./editView";
import { SpatialOffsets } from "./spatialOffsets";
import { TerrainBrush } from "./terrainBrush";
import { terrainFiles } from "./terrainFiles";
import { terrainHit } from "./terrainPick";
import { terrainPreview3D } from "./terrainPreview";

const slope = {
  columns: 4,
  rows: 4,
  width: 4,
  depth: 4,
  heights: Array.from({ length: 25 }, (_, i) => Math.floor(i / 5) / 4 + (i % 5) / 2),
};
const crop = { field: slope, bounds: { x: 2, z: 1, endX: 4, endZ: 3 }, stride: 1 };

test("a painted slope keeps identical poses through tiling and thinning", () => {
  const area = { x: -2, y: -2, width: 4, height: 4 };
  const options = { seed: 430, spacing: 0.5, scale: [0.8, 1.2] as const };
  const field = { ...slope, density: Array<number>(25).fill(1) };
  const scatter = (surface: typeof slope) =>
    scatterSurface({ ...options, surface, density: terrainDensity(surface) });
  expect(scatter(slope)(area)).toHaveLength(0);
  const full = scatter(field)(area);
  expect(full).toHaveLength(64);
  expect(scatterSurface({ ...options, surface: slope, density: () => 1 })(area)).toEqual(full);
  const thinned = { ...field, density: field.density.map((_, i) => Number(i >= 10)) };
  const plant = scatter(thinned);
  const whole = plant(area);
  const south = plant({ ...area, y: 0, height: 2 });
  const north = plant({ ...area, height: 2 });
  expect(whole).toEqual([...north, ...south]);
  expect(whole.some((pose) => pose.x <= -1)).toBeFalse();
  expect(whole.filter((pose) => pose.x >= 0)).toEqual(full.filter((pose) => pose.x >= 0));
  const survivors = new Set(whole.map(({ x, z }) => [x, z].join()));
  expect(whole).toEqual(full.filter(({ x, z }) => survivors.has([x, z].join())));
});

function tileMesh() {
  const tile = heightfieldMesh(slope, 2, 1, 4, 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(tile.positions, 3));
  geometry.setAttribute("uv", new BufferAttribute(tile.uv, 2));
  geometry.setIndex(tile.indices);
  const mesh = new Mesh(geometry, new MeshBasicMaterial());
  const parent = new Group();
  parent.position.set(3, 1, -2);
  parent.rotation.y = 0.65;
  parent.scale.set(1.8, 0.75, 1.5);
  mesh.position.x = -0.5;
  mesh.rotation.x = -0.15;
  parent.add(mesh);
  parent.updateMatrixWorld();
  return mesh;
}

function camera(kind: "perspective" | "orthographic") {
  return view3D({
    pose: affine3D.fromTRS(affine3D.identity(), {
      x: 3,
      y: 10,
      z: -2,
      qx: -Math.SQRT1_2,
      qy: 0,
      qz: 0,
      qw: Math.SQRT1_2,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
    }),
    viewport: { x: 40, y: 60, width: 640, height: 420 },
    projection:
      kind === "perspective"
        ? { kind, fovY: 1, near: 0.01, far: 100 }
        : { kind, height: 10, near: 0.01, far: 100 },
    clearColor: 0,
  });
}

function screen(view: View3D, mesh: Mesh, point: Vector3) {
  const pixel = project3D(view, mesh.localToWorld(point));
  if (pixel.kind !== "visible") throw new Error("Expected a visible tile");
  return pixel;
}

test.each(["perspective", "orthographic"] as const)(
  "%s terrain picks follow a nested, scaled slope and stop at the cropped mesh",
  (kind) => {
    const view = camera(kind);
    const mesh = tileMesh();
    const pixel = screen(view, mesh, new Vector3(0.5, 1.5, -0.25));
    const hit = terrainHit(mesh, view, pixel, crop);
    expect(hit?.x).toBeCloseTo(0.5, 5);
    expect(hit?.z).toBeCloseTo(-0.25, 5);
    const outside = screen(view, mesh, new Vector3(-0.5, 1.25, -0.25));
    expect(terrainHit(mesh, view, outside, crop)).toBeUndefined();
    expect(
      terrainHit(mesh, { ...view, projection: { ...view.projection, far: 1 } }, pixel, crop),
    ).toBeUndefined();
    mesh.scale.y = 0;
    mesh.updateMatrixWorld();
    expect(terrainHit(mesh, view, pixel, crop)).toBeUndefined();
  },
);

test("the terrain pick follows the displayed morph of a peak", () => {
  const heights = Array<number>(81).fill(0);
  heights[40] = 4;
  const field = { width: 8, depth: 8, columns: 8, rows: 8, heights };
  const tile = heightfieldMesh(field, 0, 0, 8, 8, 1, true);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(tile.positions, 3));
  geometry.setIndex(tile.indices);
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = [new BufferAttribute(tile.morph!.positionDeltas, 3)];
  const mesh = new Mesh(geometry);
  mesh.morphTargetInfluences![0] = 0.5;
  const view = camera("perspective");
  const pixel = screen(view, mesh, new Vector3(0, 2, 0));
  const hit = terrainHit(mesh, view, pixel, {
    field,
    bounds: { x: 0, z: 0, endX: 8, endZ: 8 },
    stride: 1,
  });
  expect(hit?.x).toBeCloseTo(0, 5);
  expect(hit?.z).toBeCloseTo(0, 5);
});

test("picking a packed terrain uses only the visible detail level, including its retained rim", () => {
  const heights = Array<number>(81).fill(0);
  heights[40] = 4;
  const field = { width: 8, depth: 8, columns: 8, rows: 8, heights };
  const tile = { field, bounds: { x: 0, z: 0, endX: 8, endZ: 8 }, stride: 1 };
  const fine = heightfieldMesh(field, 0, 0, 8, 8, 1, true);
  const coarse = fine.morph!.next;
  const geometry = new BufferGeometry();
  geometry.setAttribute(
    "position",
    new BufferAttribute(new Float32Array([...fine.positions, ...coarse.positions]), 3),
  );
  geometry.setIndex([...fine.indices, ...coarse.indices.map((i) => i + fine.positions.length / 3)]);
  const mesh = new Mesh(geometry);
  const view = camera("perspective");
  const center = screen(view, mesh, new Vector3(0, 0, 0));
  geometry.setDrawRange(0, fine.indices.length);
  expect(terrainHit(mesh, view, center, tile)!.x).toBeGreaterThan(0.1);
  geometry.setDrawRange(fine.indices.length, 3);
  expect(terrainHit(mesh, view, center, tile)).toBeUndefined();
  geometry.setDrawRange(fine.indices.length, coarse.indices.length);
  expect(terrainHit(mesh, view, center, tile)?.x).toBeCloseTo(0, 5);
  const rim = screen(view, mesh, new Vector3(3.9, 0, 0.5));
  expect(terrainHit(mesh, view, rim, tile)?.x).toBeCloseTo(3.9, 5);
});

test("level can sample the float32 perimeter without extending a cropped tile", () => {
  const field = { ...slope, width: 10.6, depth: 10.6 };
  const tile = heightfieldMesh(field, 2, 1, 4, 3);
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(tile.positions, 3));
  geometry.setIndex(tile.indices);
  const mesh = new Mesh(geometry);
  const view = camera("orthographic");
  const point = new Vector3().fromArray(tile.positions, tile.positions.length - 3);
  point.x -= 1e-8;
  point.z -= 1e-8;
  const hit = terrainHit(mesh, view, screen(view, mesh, point), { ...crop, field });
  expect(hit?.x).toBe(5.3);
  expect(hit?.z).toBe(2.65);
  expect(heightfieldAt(field, hit!.x, hit!.z)).toBe(field.heights[4 * 5 + 3]);
  point.x += 1e-4;
  expect(terrainHit(mesh, view, screen(view, mesh, point), { ...crop, field })).toBeUndefined();
});

test("a reflected tile can be picked from below only when it displays its back faces", () => {
  const view = camera("orthographic");
  const mesh = tileMesh();
  mesh.scale.x = -1;
  mesh.rotation.x = Math.PI;
  mesh.updateMatrixWorld();
  const pixel = screen(view, mesh, new Vector3(0.5, 1.5, -0.25));
  expect(terrainHit(mesh, view, pixel, crop)).toBeUndefined();
  mesh.material.side = DoubleSide;
  const hit = terrainHit(mesh, view, pixel, crop);
  expect(hit?.x).toBeCloseTo(0.5, 5);
  expect(hit?.z).toBeCloseTo(-0.25, 5);
  mesh.material.visible = false;
  expect(terrainHit(mesh, view, pixel, crop)).toBeUndefined();
});

const source = "terrain/ridge.terrain.json";
const file = "assets/" + source;
const author = "user:sculptor";

function workspace() {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D())
      .use(headlessRender())
      .includePresentationComponentsInPreview(),
  );
  const entity = app.world.spawn();
  app.world.add(entity, Terrain3D, { source, x: 2, z: 1, endZ: 3 });
  const registry = new ComponentRegistry();
  const session = new EditSession({
    registry,
    commands: projectCommands({ registry, dataKinds: [terrainKind] }),
    documents: new Map(),
    data: new Map([[file, slope]]),
    kinds: [terrainKind],
  });
  const ui = new Store({ file: "valley.scene", selection: ["ridge"] });
  const editor = {
    ui,
    connection: {
      get state() {
        return {
          connection: "open",
          data: session.data,
          documents: session.documents,
          status: { unsaved: [], conflicts: [], revision: session.history.length },
        };
      },
      request: async () => ({ revision: String(session.history.length) }),
    },
    viewport: new Store({ tool: "terrain" }),
    running: new Store({ resolved: null }),
    activePose: null,
    lockOf: () => null,
    assetFileOf: (path: string) => "assets/" + path,
    assetPathOf: (path: string) => path.slice("assets/".length),
    extensions: { state: { dataFiles: [terrainFiles] } },
    async sendAll(
      _label: string,
      commands: readonly { name: string; input: object }[],
      revision: Promise<string | null>,
    ) {
      const expected = await revision;
      if (expected === null) return false;
      expect(expected).toBe(String(session.history.length));
      for (const command of commands) session.run(command.name, command.input, author);
      return true;
    },
    report(error: unknown) {
      throw error;
    },
    get view() {
      return { state: { current: view } };
    },
  };
  const view = {
    app,
    editor,
    entity: (id: string) => (id === "ridge" ? entity : undefined),
    shapes: { isEligible: () => true },
  } as unknown as EditView;
  const files = new AppDataFiles(view.editor, app, true);
  files.sync();
  const capture = new Set<number>();
  const brush = new TerrainBrush(view, {
    setPointerCapture: (id) => capture.add(id),
    hasPointerCapture: (id) => capture.has(id),
    releasePointerCapture: (id) => capture.delete(id),
  });
  const mesh = tileMesh();
  const projection = camera("perspective");
  brush.show(mesh, projection);
  const from = screen(projection, mesh, new Vector3(0.25, 1.5625, 0));
  const to = screen(projection, mesh, new Vector3(1.5, 1.875, 0));
  return { app, entity, brush, files, from, to, session, ui, mesh, projection, capture };
}

test("a grounded viewport prop follows the active stroke and history without editing its anchor", async () => {
  const { app, brush, files, from, to, session, entity } = workspace();
  addTransform3D(app.world, entity);
  const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
    transformAuthoring,
    cameraAuthoring,
    spatialAuthoring,
  );
  const name = "valley.scene";
  const scene = decodeDocument(
    {
      entities: {
        ridge: { domain: "presentation", Transform3D: {}, Terrain3D: { source } },
        crate: {
          Transform3D: { y: 0.125 },
          StaticTransform3D: {},
          presentation: { components: { Model3D: { source: "box.glb" } } },
        },
      },
    },
    name,
    registry,
  );
  const document = resolveDocument(new Map([[name, scene]]), registry, name);
  const crate = app.world.spawn();
  addTransform3D(app.world, crate, { y: 0.125 });
  const offsets = new SpatialOffsets(app);
  const entities = new Map([
    ["crate", crate],
    ["ridge", entity],
  ]);
  const ground = terrainPreview3D(registry);
  function draw() {
    offsets.sync(document, entities, ground);
    expect(currentTransform3D(app.world, crate).m13).toBe(0.125);
    return sampleDrawable3D(app.world, crate, 1)!.m13;
  }
  const before = draw();
  expect(before).toBeCloseTo(1.625);
  brush.options.set({ mode: "raise", radius: 2, strength: 0.75 });
  expect(brush.start(9, from)).toBeTrue();
  expect(draw()).toBeGreaterThan(before);
  brush.cancel();
  expect(draw()).toBe(before);
  expect(brush.start(10, from)).toBeTrue();
  await brush.end(to);
  files.sync();
  const after = draw();
  expect(after).toBeGreaterThan(before);
  expect(session.history).toHaveLength(1);
  session.undo(author);
  files.sync();
  expect(draw()).toBe(before);
  session.redo(author);
  files.sync();
  expect(draw()).toBe(after);
  const empty = decodeDocument({ entities: {} }, "next.scene", registry);
  const next = resolveDocument(new Map([["next.scene", empty]]), registry, "next.scene");
  offsets.sync(next, new Map(), ground);
  expect(sampleDrawable3D(app.world, crate, 1)!.m13).toBe(0.125);
  expect(draw()).toBe(after);
  offsets.clear();
  expect(sampleDrawable3D(app.world, crate, 1)!.m13).toBe(0.125);
});

test("density previews follow both transformed uses, cancellation and one-step history", async () => {
  const { app, brush, files, session, entity, mesh, projection, from, to } = workspace();
  const second = app.world.spawn();
  app.world.add(second, Terrain3D, { source, ...crop.bounds, stride: 2 });
  const copy = tileMesh();
  copy.position.set(1, -2, 3);
  copy.rotation.y = 0.9;
  copy.updateMatrixWorld();
  const group = new Group();
  const tiles = new Map([
    [entity, mesh],
    [second, copy],
  ]);
  const draw = () => {
    brush.leave();
    brush.show(mesh, projection);
    brush.draw(group, tiles);
    group.updateMatrixWorld();
    return group.children.flatMap((batch) => {
      if (!(batch instanceof InstancedMesh)) return [];
      return Array.from({ length: batch.count }, (_, i) => {
        const matrix = new Matrix4();
        batch.getMatrixAt(i, matrix);
        return matrix.premultiply(batch.matrixWorld).elements;
      });
    });
  };
  brush.options.set({ mode: "density", density: 1, radius: 2, strength: 1 });
  expect(draw()).toHaveLength(0);
  expect(brush.start(1, from)).toBeTrue();
  brush.move(to);
  brush.sync();
  const preview = draw();
  const field = terrainSource(app, source);
  const poses = scatterSurface({
    surface: field,
    density: terrainDensity(field),
    seed: 430,
    spacing: 0.5,
    scale: [0.8, 1.2],
  })({ x: 0, y: -1, width: 2, height: 2 });
  expect(poses.length).toBeGreaterThan(1);
  expect(preview).toHaveLength(poses.length * 2);
  for (const [i, root] of [mesh, copy].entries()) {
    for (const [j, pose] of poses.entries()) {
      const at = new Vector3().copy(pose).applyMatrix4(root.matrixWorld);
      const matrix = preview[i * poses.length + j]!;
      expect(matrix[12]).toBeCloseTo(at.x, 5);
      expect(matrix[13]).toBeCloseTo(at.y, 5);
      expect(matrix[14]).toBeCloseTo(at.z, 5);
    }
  }
  expect(session.history).toHaveLength(0);
  brush.cancel();
  expect(draw()).toHaveLength(0);
  expect(brush.start(2, from)).toBeTrue();
  await brush.end(to);
  files.sync();
  expect(draw()).toEqual(preview);
  expect(session.history).toHaveLength(1);
  copy.visible = false;
  expect(draw()).toHaveLength(poses.length);
  copy.visible = true;
  brush.options.set({ mode: "erase" });
  expect(brush.start(3, from)).toBeTrue();
  await brush.end(to);
  files.sync();
  expect(draw().length).toBeLessThan(preview.length);
  session.undo(author);
  files.sync();
  expect(draw()).toEqual(preview);
  brush.exit();
  expect(group.children).toHaveLength(0);
});

test("a density stroke can paint a shared edge, leave the crop and resume without bridging", async () => {
  const { app, brush, files, session, mesh, projection } = workspace();
  const at = (x: number) =>
    screen(projection, mesh, new Vector3(x, heightfieldAt(slope, x, 0)!, 0));
  brush.options.set({ mode: "density", radius: 0.4, strength: 1 });
  expect(brush.start(1, at(0.01))).toBeTrue();
  brush.move(at(-0.5));
  brush.move(at(1.99));
  brush.sync();
  const preview = terrainSource(app, source);
  expect(preview.density?.[7]).toBe(0);
  expect(preview.density?.[12]).toBeGreaterThan(0.95);
  expect(preview.density?.[17]).toBe(0);
  expect(preview.density?.[22]).toBeGreaterThan(0.95);
  // The next tile reads the same boundary sample from the opposite triangle.
  expect(terrainDensity(preview)(-0.1, 0, 0)).toBeGreaterThan(0.85);
  await brush.end(at(1.99));
  files.sync();
  expect(terrainSource(app, source)).toEqual(preview);
  session.undo(author);
  files.sync();
  expect(terrainSource(app, source)).toEqual(slope);
  expect(session.canUndo(author)).toBeFalse();
});

test("drag previews the selected tile locally, then one undo and redo cover the entire stroke", async () => {
  const { app, brush, files, from, to, session } = workspace();
  brush.options.set({ mode: "raise", radius: 2, strength: 0.75 });
  expect(brush.start(9, from)).toBeTrue();
  const raised = terrainSource(app, source);
  expect(raised.heights[12]).toBeGreaterThan(slope.heights[12]!);
  expect(raised.heights[7]).toBe(slope.heights[7]);
  brush.move(to);
  brush.sync();
  const preview = terrainSource(app, source);
  expect(preview.heights[22]).toBeGreaterThan(raised.heights[22]!);
  expect(session.data.get(file)).toEqual(slope);
  expect(session.history).toHaveLength(0);
  await brush.end(to);
  files.sync();
  expect(session.history).toHaveLength(1);
  expect(terrainSource(app, source)).toEqual(preview);
  session.undo(author);
  files.sync();
  expect(terrainSource(app, source)).toEqual(slope);
  session.redo(author);
  files.sync();
  expect(terrainSource(app, source)).toEqual(preview);
});

test.each(["miss", "leave", "culled"])(
  "returning after a %s starts a separate line within the same undo step",
  async (reason) => {
    const { app, brush, files, from, session, mesh, projection, capture } = workspace();
    const to = screen(projection, mesh, new Vector3(1.8, 1.95, 0));
    brush.options.set({ mode: "paint", radius: 0.4, strength: 1, color: 0 });
    expect(brush.start(7, from)).toBeTrue();
    if (reason === "miss") brush.move(screen(projection, mesh, new Vector3(-1, 0, 0)));
    if (reason === "leave") brush.leave();
    if (reason === "culled") {
      expect(brush.show(undefined, projection)).toBeTrue();
      expect(capture.has(7)).toBeTrue();
      brush.move(to);
      expect(brush.show(mesh, projection)).toBeTrue();
    }
    brush.move(to);
    brush.sync();
    const preview = terrainSource(app, source);
    expect(preview.colors?.[12]).not.toBe(0xffffff);
    expect(preview.colors?.[17]).toBe(0xffffff);
    expect(preview.colors?.[22]).not.toBe(0xffffff);
    await brush.end(to);
    files.sync();
    expect(terrainSource(app, source)).toEqual(preview);
    expect(session.history).toHaveLength(1);
    session.undo(author);
    files.sync();
    expect(terrainSource(app, source)).toEqual(slope);
  },
);

test("more than 16,384 pointer samples still commit the released endpoint in one step", async () => {
  const { app, brush, files, from, to, session } = workspace();
  brush.options.set({ radius: 0.6, strength: 1 });
  brush.start(7, from);
  const samples = 16_500;
  for (let i = 1; i < samples; i++) {
    brush.move({
      x: from.x + (to.x - from.x) * (i / samples),
      y: from.y + (to.y - from.y) * (i / samples),
    });
    if (i % 50 === 0) brush.sync();
  }
  await brush.end(to);
  files.sync();
  const edited = terrainSource(app, source);
  expect(edited.heights[12]).toBeGreaterThan(slope.heights[12]!);
  expect(edited.heights[17]).toBeGreaterThan(slope.heights[17]!);
  expect(edited.heights[22]).toBeGreaterThan(slope.heights[22]!);
  expect(session.history).toHaveLength(1);
  session.undo(author);
  files.sync();
  expect(terrainSource(app, source)).toEqual(slope);
});

test("a temporarily unrendered tile stays selectable, hiding it explicitly cancels the draft", async () => {
  const { app, entity, brush, from, to, session, mesh, projection, capture } = workspace();
  expect(brush.show(undefined, projection)).toBeTrue();
  expect(brush.start(7, from)).toBeFalse();
  expect(brush.show(mesh, projection)).toBeTrue();
  expect(brush.start(7, from)).toBeTrue();
  app.world.set(entity, Terrain3D, { visible: false });
  expect(brush.show(undefined, projection)).toBeFalse();
  expect(capture.size).toBe(0);
  expect(terrainSource(app, source)).toEqual(slope);
  await brush.end(to);
  expect(session.history).toHaveLength(0);
});

test("cancel drops the painted preview even when the viewport already displayed it", async () => {
  const { app, brush, files, from, to, session, mesh, projection, capture } = workspace();
  brush.options.set({ mode: "paint", color: 0xff0044, shape: "square", strength: 1 });
  brush.start(3, from);
  expect(capture.has(3)).toBeTrue();
  expect(terrainSource(app, source).colors?.[12]).not.toBe(0xffffff);
  brush.show(mesh, projection);
  expect(brush.cancel()).toBeTrue();
  expect(capture.size).toBe(0);
  expect(terrainSource(app, source)).toEqual(slope);
  await brush.end(to);
  expect(session.history).toHaveLength(0);
  brush.options.set({ mode: "raise" });
  brush.start(4, to);
  expect(terrainSource(app, source).colors).toBeUndefined();
  await brush.end(to);
  files.sync();
  expect(terrainSource(app, source).colors).toBeUndefined();
});

test("cancelling a released stroke before its revision arrives leaves the next stroke alone", async () => {
  const { app, brush, from, to, session, files } = workspace();
  brush.options.set({ mode: "paint" });
  brush.start(7, from);
  const pending = brush.end(to);
  expect(brush.cancel()).toBeTrue();
  expect(terrainSource(app, source)).toEqual(slope);
  brush.options.set({ mode: "raise" });
  expect(brush.start(8, to)).toBeTrue();
  await pending;
  expect(brush.pointer).toBe(8);
  await brush.end(to);
  files.sync();
  expect(terrainSource(app, source).colors).toBeUndefined();
  expect(session.history).toHaveLength(1);
});

test("switching scenes or replacing the source drops the draft without restoring stale data", async () => {
  const { app, brush, files, from, to, session, ui } = workspace();
  brush.start(2, from);
  ui.set({ file: "other.scene" });
  brush.sync();
  expect(terrainSource(app, source)).toEqual(slope);
  await brush.end(to);
  expect(session.history).toHaveLength(0);
  ui.set({ file: "valley.scene" });
  brush.start(3, to);
  session.run("data.set", { file, path: ["heights", "12"], value: 9 }, "user:other");
  files.sync();
  brush.sync();
  await brush.end(to);
  expect(session.history).toHaveLength(1);
  expect(terrainSource(app, source)).toEqual(terrainOf(session.data.get(file)!));
  expect(terrainSource(app, source).heights[12]).toBe(9);
});

test("a World restore cancels the stroke even if the same entity slot still exists", async () => {
  const { app, brush, capture, from, to, session } = workspace();
  const before = app.world.snapshot();
  brush.start(7, from);
  app.world.restore(before);
  await brush.end(to);
  expect(capture.size).toBe(0);
  expect(terrainSource(app, source)).toEqual(slope);
  expect(session.history).toHaveLength(0);
});

test("a removed source stays removed when a captured stroke ends", async () => {
  const { app, brush, files, from, to, session } = workspace();
  brush.start(1, from);
  session.run("document.write", { file, document: null }, "user:other");
  files.sync();
  await brush.end(to);
  expect(session.history).toHaveLength(1);
  expect(() => terrainSource(app, source)).toThrow(source);
});

test("a zero-strength brush and an ambiguous selection cannot add a history step", async () => {
  const { app, brush, from, to, session, ui, mesh, projection } = workspace();
  brush.options.set({ strength: 0 });
  brush.start(1, from);
  await brush.end(to);
  ui.set({ selection: ["ridge", "hill"] });
  expect(brush.show(mesh, projection)).toBeFalse();
  expect(brush.start(2, to)).toBeFalse();
  expect(session.history).toHaveLength(0);
  expect(terrainSource(app, source)).toEqual(slope);
});
