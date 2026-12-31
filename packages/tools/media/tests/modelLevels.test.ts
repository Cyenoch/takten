import { expect, test } from "bun:test";
import { join } from "node:path";
import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import { EXTMeshGPUInstancing, type InstancedMesh } from "@gltf-transform/extensions";
import { modelParts3D, readModelDescriptor3D } from "@takten/assets";
import { loadAuthoring } from "@takten/build";
import { ProjectDocuments } from "@takten/session";
import { DoubleSide, Mesh, MeshBasicMaterial, Raycaster, Vector3 } from "three";
import { collisionSurface } from "../../build/src/collisionSurface";
import { compileServerDocuments } from "../../build/src/scenes";
import { readNativeModel } from "../../../backends/render-native/src/spatialModelData";
import { grove } from "./levelFixture";
import { testProjects } from "./project";

const project = testProjects();
const plugin = { use: "@takten/media/models" };
const path = "grove.glb";
const base = "grove.lod";
const authoring = `import { ComponentRegistry } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as camera } from "@takten/camera/authoring";
import { authoring as graphics } from "@takten/graphics3d/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform,camera,graphics);`;
const scene = JSON.stringify({
  entities: {
    trees: {
      domain: "presentation",
      Transform3D: {},
      Model3D: { source: path, scene: "Grove" },
      VisibilityRange3D: { base, deviation: 0.05 },
    },
  },
});

test("a shared doorway stays clear even when the deviation bound could hide its loss", async () => {
  const wall = (filled: boolean, z = 0.5, slot = "stone") => {
    const doc = new Document();
    const buffer = doc.createBuffer();
    const vertices: number[] = [],
      triangles: number[] = [];
    const panel = (left: number, right: number) => {
      const first = vertices.length / 3;
      vertices.push(left, -0.5, z, right, -0.5, z, right, 0.5, z, left, 0.5, z);
      triangles.push(first, first + 1, first + 2, first, first + 2, first + 3);
    };
    panel(-0.5, -0.125);
    panel(0.125, 0.5);
    if (filled) panel(-0.125, 0.125);
    const primitive = doc
      .createPrimitive()
      .setAttribute(
        "POSITION",
        doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array(vertices)),
      )
      .setIndices(
        doc.createAccessor("", buffer).setType("SCALAR").setArray(new Uint16Array(triangles)),
      )
      .setMaterial(doc.createMaterial(slot));
    const model = doc.createNode("wall").setMesh(doc.createMesh().addPrimitive(primitive));
    doc.createScene("Facade").addChild(model);
    return new NodeIO().writeBinary(doc);
  };
  const file = "scenes/main.scene";
  const exact = "wall.glb",
    coarse = "base.glb";
  const entities = {
    ground: {
      Transform3D: {},
      RigidBody3D: { type: "fixed" },
      Collider3D: { shape: "heightfield", geometry: "slope" },
    },
    anchor: { Transform3D: { x: 2, scaleX: 3, scaleY: 2, qy: 0.6, qw: 0.8 } },
    room: {
      domain: "presentation",
      parent: "anchor",
      Transform3D: {},
      Interior3D: { front: "wall" },
    },
    next: {
      domain: "presentation",
      parent: "anchor",
      Transform3D: { z: 1 },
      Interior3D: { back: "wall" },
    },
    wall: {
      domain: "presentation",
      parent: "room",
      Transform3D: {},
      Model3D: { source: exact, scene: "Facade" },
      VisibilityRange3D: { base: coarse, chunk: "room", deviation: 0.75, minimumDistance: 12 },
    },
    door: {
      domain: "presentation",
      Opening3D: { from: "room", to: "next", face: "front", width: 0.25 },
    },
  };
  const {
    generate,
    root,
    project: opened,
  } = await project(
    "facade",
    { use: "@takten/media/models", config: { compression: "none" } },
    {
      "src/authoring.ts": `
      import { ComponentRegistry } from "@takten/scene";
      import { authoring as transform } from "@takten/transform/authoring";
      import { authoring as camera } from "@takten/camera/authoring";
      import { authoring as graphics } from "@takten/graphics3d/authoring";
      import { physics3dAuthoring } from "@takten/physics3d/authoring";
      import { geometryCatalog3D } from "@takten/physics3d";
      const catalog = geometryCatalog3D([{ name: "slope", kind: "heightfield",
        columns: 2, rows: 1, width: 8, depth: 4, heights: [0,0,0.25,0.25,0.5,0.5] }]);
      export const registry = new ComponentRegistry({ names: { layer: ["world"], physics3d: ["world"] } })
        .use(transform, camera, graphics, physics3dAuthoring(catalog));
      export const navigation3D = [{ scene: "scenes/main.scene",
        profile: { cellSize: 0.2, cellHeight: 0.1, radius: 0.4, height: 1.8, climb: 0.3, slope: 45 } }];
    `,
      [file]: JSON.stringify({ entities }),
      ["assets/" + exact]: await wall(false),
      ["assets/" + coarse]: await wall(false),
    },
  );
  const original = await generate();
  const index = original.models.spatialIndex!;
  expect(index.placements).toMatchObject([
    {
      file,
      part: "wall",
      chunk: "room",
      scene: "Facade",
      exact,
      base: coarse,
      minimumDistance: 12,
      openings: ["door"],
      certificate: {
        bound: 0,
        materials: ["stone"],
        exact: { triangles: 4 },
        base: { triangles: 4 },
      },
    },
  ]);
  expect(index.placements[0]!.bounds.min[0]).toBeCloseTo(2.06, 5);
  expect(index.placements[0]!.bounds.max[0]).toBeCloseTo(2.9, 5);
  expect(original.presentationModule).toContain(index.revision);
  expect((await generate()).models.spatialIndex).toEqual(index);
  const probe = (built: typeof original) => {
    const fixed = built.fixedOccurrences3D!.get(file)![0]!;
    const shape = collisionSurface(fixed.collider, fixed.geometry)!;
    const material = new MeshBasicMaterial({ side: DoubleSide });
    try {
      const mesh = new Mesh(shape, material);
      const ray = new Raycaster(new Vector3(2, 3, 0), new Vector3(0, -1, 0));
      return ray.intersectObject(mesh)[0]!.point.y;
    } finally {
      shape.dispose();
      material.dispose();
    }
  };
  expect(probe(original)).toBeCloseTo(0.375, 6);
  const replacement = join(root, "assets", coarse);
  await Bun.write(replacement, await wall(true));
  await expect(generate()).rejects.toThrow(/main.scene.*wall.*base.glb.*door/);
  await Bun.write(replacement, await wall(false, 0.5, "glass"));
  await expect(generate()).rejects.toThrow(/main.scene.*wall.*slot.*stone.*base.glb/);
  await Bun.write(replacement, await wall(false, 0.55));
  const updated = await generate();
  const next = updated.models.spatialIndex!;
  expect(next.revision).not.toBe(index.revision);
  expect(next.resources[coarse]!.revision).not.toBe(index.resources[coarse]!.revision);
  expect(next.resources[exact]).toEqual(index.resources[exact]);
  expect(next.placements[0]!.certificate.bound).toBeGreaterThanOrEqual(0.05);
  expect(next.placements[0]!.certificate.bound).toBeLessThanOrEqual(0.75);
  expect(next.placements[0]!.bounds.max[0]).toBeCloseTo(2.948, 5);
  const model = (built: typeof original) => built.models.assets.get(exact)!.file;
  expect(await model(updated).content.bytes()).toEqual(await model(original).content.bytes());
  expect(model(updated).siblings).toEqual(model(original).siblings);
  expect(next.resources[exact]!.bytes).toBe(
    model(updated).siblings!.reduce(
      (size, part) => size + part.bytes.byteLength,
      model(updated).content.size,
    ),
  );
  expect(updated.geometry3D!.fingerprint).toBe(original.geometry3D!.fingerprint);
  expect(updated.navigation3D![file]!.digest).toBe(original.navigation3D![file]!.digest);
  expect(probe(updated)).toBe(probe(original));
  await Bun.write(replacement, "incomplete upload");
  await expect(generate()).rejects.toThrow(/base.glb/);
  const server = await compileServerDocuments(opened, new Map());
  expect(server.geometry3D!.fingerprint).toBe(original.geometry3D!.fingerprint);
  expect(server.navigation3D![file]!.digest).toBe(original.navigation3D![file]!.digest);
  expect(server.data[file]!.entities).toEqual(original.data[file]!.entities);
});

test("a generated base reduces solid triangles and keeps shared cutout, part and instance streams intact", async () => {
  const bytes = await grove();
  const {
    assets,
    generate,
    project: opened,
    root,
  } = await project("grove", plugin, {
    "src/authoring.ts": authoring,
    "scenes/main.scene": scene,
    ["assets/" + path]: bytes,
    ["assets/" + base]: JSON.stringify({ source: path, ratio: 0.5, error: 0.01 }),
  });
  const built = await generate();
  const occurrence = built.data["scenes/main.scene"]!.presentation!.entities[0]!;
  expect(occurrence.components.Model3D?.source).toEqual({ asset: "model3d", path, deferred: true });
  expect(assets.kinds(opened).get("model3d")).toEqual([path, base]);
  const read = async (key: string) => {
    const model = readModelDescriptor3D(key, await (await assets.read(opened, key))!.json());
    const resources: Record<string, Uint8Array<ArrayBuffer>> = {};
    for (const part of model.resources)
      resources[part.uri] = await (await assets.read(opened, part.path))!.bytes();
    const io = new NodeIO().registerExtensions([EXTMeshGPUInstancing]);
    const doc = await io.readJSON({ json: model.gltf as unknown as GLTF.IGLTF, resources });
    return { model, tree: doc.getRoot() };
  };
  const near = await read(path);
  const far = await read(base);
  expect(far.model.nodeNames).toEqual(near.model.nodeNames);
  expect(far.model.materials).toEqual(near.model.materials);
  const [trunk, leaf, prop, water] = far.tree.listMeshes().flatMap((mesh) => mesh.listPrimitives());
  expect(trunk!.getIndices()!.getCount()).toBe(6);
  const points = trunk!.getAttribute("POSITION")!;
  const colors = trunk!.getAttribute("COLOR_0")!;
  expect(new Set(trunk!.getIndices()!.getArray()!).size).toBe(4);
  expect(points).toBe(leaf!.getAttribute("POSITION")!);
  expect(colors.getArray()).toBeInstanceOf(Uint8Array);
  expect(colors.getNormalized()).toBeTrue();
  for (const i of new Set(trunk!.getIndices()!.getArray()!)) {
    const [x, y] = points.getElement<[number, number, number]>(i, [0, 0, 0]);
    expect(colors.getElement<number[]>(i, [])).toEqual([x, y, 0, 1]);
  }
  const originals = near.tree.listMeshes().flatMap((mesh) => mesh.listPrimitives());
  expect(originals[0]!.getIndices()!.getCount()).toBe(12);
  for (const [i, kept] of [leaf!, prop!, water!].entries()) {
    const exact = originals[i + 1]!;
    expect(kept.getIndices()!.getArray()).toEqual(exact.getIndices()!.getArray());
    for (const semantic of exact.listSemantics())
      expect(kept.getAttribute(semantic)!.getArray()).toEqual(
        exact.getAttribute(semantic)!.getArray(),
      );
  }
  expect(prop!.getExtras()).toEqual({ taktenParts: [{ part: "handle", start: 3, count: 6 }] });
  const instanced = far.tree
    .listNodes()[0]!
    .getExtension<InstancedMesh>(EXTMeshGPUInstancing.EXTENSION_NAME)!;
  expect(instanced.getAttribute("TRANSLATION")!.getElement<number[]>(1, [])).toEqual([-1, 2, 4]);
  expect(instanced.getAttribute("SCALE")!.getElement<number[]>(1, [])).toEqual([1, 2, 3]);
  const out = join(root, "dist");
  const { published } = await assets.publish(opened, "web", out, {
    hashNames: true,
    graphics3D: true,
    models: built.models,
  });
  expect(await Bun.file(join(out, published.files[base]!)).json()).toEqual(far.model);
  expect(await Bun.file(join(root, "assets", path)).bytes()).toEqual(bytes);
  const flat = await assets.publish(opened, "web", join(root, "flat"), {
    graphics3D: false,
    hashNames: false,
    models: built.models,
  });
  expect(flat.published.files).toEqual({});
});

test("a single-scene level preserves binding names, normalized cutout coordinates and root heights across targets", async () => {
  const {
    assets,
    generate,
    project: opened,
    root,
  } = await project("bank", plugin, {
    "src/authoring.ts": authoring,
    "scenes/main.scene": scene.replace("Grove", "Bank"),
    ["assets/" + path]: await grove(),
    ["assets/" + base]: JSON.stringify({ source: path, scene: "Bank", error: 0.01 }),
  });
  const built = await generate();
  const file = built.models.assets.get(base)!.file;
  const descriptor = readModelDescriptor3D(base, await file.content.json());
  expect(descriptor.scenes).toEqual(["Bank"]);
  expect(descriptor.nodeNames).toEqual(["Rushes"]);
  expect(descriptor.materials).toEqual(["material_4"]);
  expect(modelParts3D(descriptor, 0, 0)).toEqual([{ part: "hedge", start: 0, count: 12 }]);
  const out = join(root, "native");
  const { published } = await assets.publish(opened, "native", out, {
    graphics3D: true,
    hashNames: false,
  });
  const packet = readNativeModel(base, await Bun.file(join(out, published.files[base]!)).bytes());
  expect(packet.descriptor).toEqual(descriptor);
  const mesh = packet.meshes[0]!;
  expect(mesh.indices.length).toBe(12);
  const resources = Object.fromEntries(
    descriptor.resources.map(({ uri, path }) => [
      uri,
      new Uint8Array(file.siblings!.find((part) => part.path === path)!.bytes),
    ]),
  );
  const io = new NodeIO().registerExtensions([EXTMeshGPUInstancing]);
  const doc = await io.readJSON({ json: descriptor.gltf as unknown as GLTF.IGLTF, resources });
  const prim = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  const points = prim.getAttribute("POSITION")!;
  expect(points.getCount()).toBe(8);
  // Without normals, native packing splits corners to produce flat shading.
  const corners = Array.from(prim.getIndices()!.getArray()!, (i) =>
    points.getElement<number[]>(i, []),
  );
  const packed = Array.from(mesh.indices, (i) => {
    const offset = i * mesh.stride;
    const x = mesh.data.getFloat32(offset, true);
    const y = mesh.data.getFloat32(offset + 4, true);
    expect(mesh.data.getFloat32(offset + mesh.stride - 4, true)).toBe(x >= 2 ? y - 2 : y);
    return [x, y, mesh.data.getFloat32(offset + 8, true)];
  });
  expect(packed).toEqual(corners);
  const uv = prim.getAttribute("TEXCOORD_0")!;
  expect(uv.getNormalized()).toBeTrue();
  expect(prim.getMaterial()!.getAlphaCutoff()).toBe(0.43);
  const cards = Array.from(prim.getIndices()!.getArray()!.slice(-6));
  expect(cards.map((i) => uv.getElement<number[]>(i, []))).toEqual([
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 0],
    [1, 1],
    [0, 1],
  ]);
  for (const target of ["wechat", "douyin"] as const) {
    const dir = join(root, target);
    const build = await assets.publish(opened, target, dir, {
      graphics3D: true,
      hashNames: false,
      models: built.models,
    });
    expect(await Bun.file(join(dir, build.published.files[base]!)).json()).toEqual(descriptor);
  }
  for (const alphaMode of ["blend", "mask", "hash"]) {
    const switched = JSON.parse(scene.replace("Grove", "Bank"));
    switched.entities.trees.Surface3D = { slot: "material_4", alphaMode };
    await Bun.write(join(root, "scenes/main.scene"), JSON.stringify(switched));
    await expect(generate()).rejects.toThrow(/trees.*material_4.*alpha override/);
  }
});

test("failed source replacements retain the previous model pair and block mismatched or deforming inputs", async () => {
  const recipe = { source: path, scene: "Grove", error: 0.12 };
  const {
    assets,
    generate,
    project: opened,
    root,
  } = await project("conversion", plugin, {
    "src/authoring.ts": authoring,
    "scenes/main.scene": scene,
    ["assets/" + path]: await grove(),
    ["assets/" + base]: JSON.stringify(recipe),
  });
  const read = async (name: string) => (await assets.read(opened, name))!.text();
  await generate();
  const before = await Promise.all([read(path), read(base)]);
  await Bun.write(join(root, "assets", path), await grove(0.03));
  await expect(generate()).rejects.toThrow(/trees.*deviation exceeds/);
  expect(await Promise.all([read(path), read(base)])).toEqual(before);
  await Bun.write(join(root, "assets", path), await grove(0.01));
  await generate();
  expect(await read(base)).not.toBe(before[1]!);
  const level = join(root, "assets", base);
  await Bun.write(level, JSON.stringify({ ...recipe, source: "other.glb" }));
  await Bun.write(join(root, "assets/other.glb"), await grove());
  await expect(generate()).rejects.toThrow(/trees.*other.glb.*expected grove.glb/);
  await Bun.write(level, JSON.stringify({ ...recipe, ratio: 1 }));
  await expect(generate()).rejects.toThrow(/grove.lod.*ratio/s);
  await Bun.write(level, JSON.stringify(recipe));
  await Bun.write(
    join(root, "assets", path),
    Bun.file(new URL("./fixtures/Fox.glb", import.meta.url)),
  );
  await expect(
    assets.convert(base, Bun.file(level), { project: opened, target: "dev" }),
  ).rejects.toThrow(/grove.lod.*rigid/);
});

test("renaming the exact model updates its level recipe and the scene", async () => {
  const {
    project: opened,
    generate,
    root,
  } = await project("rename-level", plugin, {
    "src/authoring.ts": authoring,
    "scenes/main.scene": scene,
    ["assets/" + path]: await grove(),
    ["assets/" + base]: JSON.stringify({ source: path, error: 0.01 }),
  });
  const docs = await ProjectDocuments.open(opened, await loadAuthoring(opened), () => undefined);
  await docs.run("asset.rename", { from: "assets/" + path, to: "assets/woods.glb" }, "user:artist");
  await docs.save();
  expect(await Bun.file(join(root, "assets", base)).json()).toMatchObject({ source: "woods.glb" });
  const built = await generate();
  expect(built.models.assets.has("woods.glb")).toBeTrue();
});

test("a target override and a source edit change the prewarmed level and its private buffers together", async () => {
  const recipe = JSON.stringify({ source: path, scene: "Grove", error: 0.12 });
  const {
    generate,
    root,
    assets,
    project: opened,
  } = await project("target-level", plugin, {
    "takten.json": JSON.stringify({
      name: "target-level",
      plugins: [plugin, { use: "@takten/build/overrides", config: { web: { dir: "web-assets" } } }],
    }),
    "src/authoring.ts":
      authoring +
      `
      export const preparationSets={trees:{models:[{id:"far",path:"grove.lod",scene:"Grove",passes:["color"]}]}};
    `,
    "scenes/main.scene": scene,
    ["assets/" + path]: await grove(),
    ["assets/" + base]: recipe,
    ["web-assets/" + path]: await grove(0.01),
  });
  const local = await generate();
  const web = await generate(undefined, "web");
  const revision = async (built: typeof local) =>
    (await built.models.assets.get(base)!.file.content.json()).resources[0].path;
  expect(await revision(web)).not.toBe(await revision(local));
  expect(web.presentationModule).not.toBe(local.presentationModule);
  const out = join(root, "dist");
  await Bun.write(join(root, "web-assets", path), await grove(0.03));
  const { published } = await assets.publish(opened, "web", out, {
    hashNames: false,
    models: web.models,
  });
  expect(published.files[await revision(web)]).toBeDefined();
  await expect(generate(undefined, "web")).rejects.toThrow(/trees.*deviation exceeds/);
});
