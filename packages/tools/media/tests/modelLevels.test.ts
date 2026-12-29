import { expect, test } from "bun:test";
import { join } from "node:path";
import { NodeIO, type GLTF } from "@gltf-transform/core";
import { EXTMeshGPUInstancing, type InstancedMesh } from "@gltf-transform/extensions";
import { modelParts3D, readModelDescriptor3D } from "@takten/assets";
import { loadAuthoring } from "@takten/build";
import { ProjectDocuments } from "@takten/session";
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
  const switched = JSON.parse(scene.replace("Grove", "Bank"));
  switched.entities.trees.Surface3D = { slot: "material_4", alphaMode: "blend" };
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify(switched));
  await expect(generate()).rejects.toThrow(/trees.*material_4.*alpha override/);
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
