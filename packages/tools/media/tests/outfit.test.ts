import { expect, test } from "bun:test";
import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import { modelParts3D, prepareOutfit3D } from "@takten/assets";
import { authorSkinnedOutfit3D, bakeSkinnedOutfit3D } from "@takten/media/model-bake";

import { compileModel } from "../src/models/compile";

const io = new NodeIO();
const pieces = [
  { node: "shirt", part: "shirt", coveredBy: 1 },
  { node: "legs", part: "legs" },
  { node: "coat", part: "coat", requires: 1 },
  { node: "bib straps", part: "straps", requires: 2, coveredBy: 1 },
  { node: "coat straps", part: "straps", requires: 3 },
];

function fixture(names: readonly string[]) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const joint = doc.createNode("hand");
  const skin = doc.createSkin().addJoint(joint);
  const cloth = doc.createMaterial("Cloth");
  const scene = doc.createScene("Main").addChild(joint);
  doc.getRoot().setDefaultScene(scene);
  const nodes = names.map((name, i) => {
    const x = i * 2;
    const positions = new Float32Array([x, 0, 0, x + 1, 0, 0, x, 1, 0]);
    const weights = new Uint16Array([65535, 0, 0, 0, 65535, 0, 0, 0, 65535, 0, 0, 0]);
    const field = () => doc.createAccessor().setBuffer(buffer);
    const part = doc
      .createPrimitive()
      .setMaterial(cloth)
      .setIndices(
        field()
          .setType("SCALAR")
          .setArray(new Uint16Array([0, 1, 2])),
      )
      .setAttribute("POSITION", field().setType("VEC3").setArray(positions))
      .setAttribute("WEIGHTS_0", field().setType("VEC4").setArray(weights).setNormalized(true))
      .setAttribute("JOINTS_0", field().setType("VEC4").setArray(new Uint8Array(12)));
    const node = doc.createNode(name).setMesh(doc.createMesh().addPrimitive(part)).setSkin(skin);
    scene.addChild(node);
    return node;
  });
  return { doc, nodes };
}

test("import batches the default body and fitted pieces on one skin, preserving encoded weights", async () => {
  const { doc } = fixture(pieces.map((p) => p.node));
  authorSkinnedOutfit3D(doc, "Actor", pieces);
  const source = await io.writeBinary(doc);
  const model = (await io.readBinary(source)).getRoot();
  expect(model.listNodes().map((n) => n.getName())).toEqual(["hand", "Actor"]);
  expect(model.listNodes()[1]!.getMesh()!.listPrimitives()[0]!.getIndices()!.getCount()).toBe(6);
  const first = await compileModel("actor.glb", source, {});
  const second = await compileModel("actor.glb", source, {});
  expect(second).toEqual(first);
  const json = first.descriptor.gltf as unknown as GLTF.IGLTF;
  expect(json.meshes).toHaveLength(1);
  expect(json.meshes![0]!.primitives).toHaveLength(1);
  const primitive = json.meshes![0]!.primitives[0]!;
  expect(json.accessors![primitive.attributes.WEIGHTS_0!]).toMatchObject({
    componentType: 5123,
    normalized: true,
    count: 15,
  });
  expect(first.modelAnimation?.scenes[0]!.nodes.map((n) => n.id)).toEqual(["hand", "Actor"]);
  const ranges = modelParts3D(first.descriptor, 1, 0)!;
  const views = prepareOutfit3D(
    ranges,
    Uint16Array.from({ length: 15 }, (_, i) => i),
    (indices, visible) => ({ indices, visible }),
  )!;
  expect([...views.select(0).indices]).toEqual([0, 1, 2, 3, 4, 5]);
  expect([...views.select(3).indices]).toEqual([3, 4, 5, 6, 7, 8, 12, 13, 14]);
  const baked = (await io.readBinary(await bakeSkinnedOutfit3D(source, 3))).getRoot();
  const selected = baked.listMeshes()[0]!.listPrimitives()[0]!;
  expect(selected.getIndices()!.getArray()).toEqual(Uint16Array.from({ length: 9 }, (_, i) => i));
  expect(selected.getAttribute("POSITION")!.getCount()).toBe(9);
  expect(selected.getExtras().taktenParts).toEqual(views.select(3).visible);
  expect(baked.listSkins()[0]!.listJoints()[0]!.getName()).toBe("hand");
});

test("independent groups and a second material stay bounded on the same rig", async () => {
  const items = Array.from({ length: 9 }, (_, i) => ({
    node: "piece" + i,
    part: "piece" + i,
    ...(i && { requires: 2 ** (i - 1) }),
  }));
  const { doc, nodes } = fixture(items.map((p) => p.node));
  nodes
    .at(-1)!
    .getMesh()!
    .listPrimitives()[0]!
    .setMaterial(doc.createMaterial("Glass").setAlphaMode("BLEND"));
  authorSkinnedOutfit3D(doc, "Actor", items);
  const bytes = await io.writeBinary(doc);
  const { descriptor } = await compileModel("actor.glb", bytes);
  const json = descriptor.gltf as unknown as GLTF.IGLTF;
  expect(json.meshes![0]!.primitives).toHaveLength(4);
  expect(json.skins).toHaveLength(1);
  const bare = await io.readBinary(await bakeSkinnedOutfit3D(bytes, 0));
  expect(bare.getRoot().listMeshes()[0]!.listPrimitives()).toHaveLength(1);
  await expect(bakeSkinnedOutfit3D(bytes, 256)).rejects.toThrow("outfit");
});

test("a mismatched skin or invalid detached attachment fails at the source", async () => {
  const { doc, nodes } = fixture(pieces.map((p) => p.node));
  const coat = nodes[2]!;
  const skin = coat.getSkin();
  coat.setSkin(doc.createSkin());
  expect(() => authorSkinnedOutfit3D(doc, "Actor", pieces)).toThrow(/coat.*skin/);
  coat.getSkin()!.dispose();
  coat.setSkin(skin);
  authorSkinnedOutfit3D(doc, "Actor", pieces);
  const extra = doc
    .getRoot()
    .listMeshes()
    .find((mesh) => mesh.getExtras().taktenOutfit)!;
  const joints = extra.listPrimitives()[0]!.getAttribute("JOINTS_0")!.getArray()!;
  joints[0] = 4;
  await expect(compileModel("actor.glb", await io.writeBinary(doc))).rejects.toThrow(
    /JOINTS_0|joint/i,
  );
  joints[0] = 0;
  extra.setExtras({ taktenOutfit: "hand" });
  await expect(compileModel("actor.glb", await io.writeBinary(doc))).rejects.toThrow(
    /taktenOutfit.*hand/,
  );
});
