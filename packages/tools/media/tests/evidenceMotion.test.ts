import { Document, NodeIO, type GLTF } from "@gltf-transform/core";
import { expect, test } from "bun:test";
import sharp from "sharp";
import { renderMotionStrip } from "../src/models/evidence";

async function movingTriangle(
  mode: "node" | "skin" | "morph" | "step",
  options: { doubleSided?: boolean; parentScale?: [number, number, number] } = {},
) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const attribute = (type: GLTF.AccessorType, values: number[]) =>
    doc.createAccessor("", buffer).setType(type).setArray(new Float32Array(values));
  const scene = doc.createScene("Model");
  const triangle = doc
    .createPrimitive()
    .setAttribute("POSITION", attribute("VEC3", [0, 0, 0, 1, 0, 0, 0, 1, 0]))
    .setMaterial(
      doc
        .createMaterial()
        .setBaseColorFactor([1, 0, 0, 1])
        .setDoubleSided(options.doubleSided ?? false),
    );
  const node = doc.createNode("Triangle").setMesh(doc.createMesh().addPrimitive(triangle));
  if (options.parentScale)
    scene.addChild(doc.createNode("Parent").setScale(options.parentScale).addChild(node));
  else scene.addChild(node);
  let target = node;
  if (mode === "skin") {
    target = doc.createNode("Joint");
    scene.addChild(target);
    node.setSkin(doc.createSkin().addJoint(target));
    triangle
      .setAttribute(
        "JOINTS_0",
        doc.createAccessor("", buffer).setType("VEC4").setArray(new Uint8Array(12)),
      )
      .setAttribute(
        "WEIGHTS_0",
        doc
          .createAccessor("", buffer)
          .setType("VEC4")
          .setNormalized(true)
          .setArray(new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0])),
      );
  }
  if (mode === "morph")
    triangle.addTarget(
      doc
        .createPrimitiveTarget()
        .setAttribute("POSITION", attribute("VEC3", [1, 0, 0, 1, 0, 0, 1, 0, 0])),
    );
  const sampler = doc
    .createAnimationSampler()
    .setInterpolation(mode === "step" ? "STEP" : "LINEAR")
    .setInput(attribute("SCALAR", [0, 1]))
    .setOutput(
      mode === "morph" ? attribute("SCALAR", [0, 2]) : attribute("VEC3", [0, 0, 0, 2, 0, 0]),
    );
  doc
    .createAnimation("Move")
    .addSampler(sampler)
    .addChannel(
      doc
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(target)
        .setTargetPath(mode === "morph" ? "weights" : "translation"),
    );
  return new NodeIO().writeBinary(doc);
}

test("delivery strips respect material sides and reflected world transforms", async () => {
  async function coverage(glb: Uint8Array, camera: "front" | "back") {
    const { png } = await renderMotionStrip(glb, {
      clip: "Move",
      times: [0],
      camera,
      width: 32,
      padding: 0,
    });
    const alpha = await sharp(png).extractChannel("alpha").raw().toBuffer();
    return alpha.filter((value) => value > 0).length;
  }
  const single = await movingTriangle("node");
  const both = await movingTriangle("node", { doubleSided: true });
  const mirrorX = await movingTriangle("node", { parentScale: [-1, 1, 1] });
  const mirrorZ = await movingTriangle("node", { parentScale: [1, 1, -1] });
  for (const glb of [single, mirrorX]) {
    expect(await coverage(glb, "front")).toBe(528);
    expect(await coverage(glb, "back")).toBe(0);
  }
  expect(await coverage(both, "front")).toBe(528);
  expect(await coverage(both, "back")).toBe(528);
  expect(await coverage(mirrorZ, "front")).toBe(0);
  expect(await coverage(mirrorZ, "back")).toBe(528);
});

for (const mode of ["node", "skin", "morph"] as const) {
  test(`sample emitted ${mode} animation at three absolute times in a fixed frame`, async () => {
    const glb = await movingTriangle(mode);
    const { png, frame } = await renderMotionStrip(glb, {
      clip: "Move",
      times: [0, 0.5, 1],
      camera: "front",
      width: 60,
      height: 20,
      padding: 0,
    });
    const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    expect(frame.pixelsPerMeter).toBe(20);
    expect([info.width, info.height]).toEqual([180, 20]);
    const pixel = (x: number) => [...data.subarray((15 * 180 + x) * 4, (15 * 180 + x) * 4 + 4)];
    for (let i = 0; i < 3; i++) {
      expect(pixel(80 * i + 3)).toEqual([255, 0, 0, 255]);
      expect(pixel(60 * i + 20 * ((i + 1) % 3) + 3)[3]).toBe(0);
    }
  });
}

test("a sample immediately before a STEP key stays on the earlier pose", async () => {
  const glb = await movingTriangle("step");
  const { png } = await renderMotionStrip(glb, {
    clip: "Move",
    times: [1 - 1e-9, 1],
    camera: "front",
    width: 60,
    height: 20,
    padding: 0,
  });
  const data = await sharp(png).raw().toBuffer();
  expect(data[4 * (15 * 120 + 3) + 3]).toBe(255);
  expect(data[4 * (15 * 120 + 103) + 3]).toBe(255);
});

test("an imported Fox uses its texture and deformed vertices in aligned before and after rows", async () => {
  const fox = await Bun.file(
    new URL("../../../../examples/spatial/assets/Fox.glb", import.meta.url),
  ).bytes();
  const options = {
    camera: "side",
    clip: "Walk",
    beforeClip: "Run",
    before: fox,
    times: [0, 0.15],
    width: 120,
    height: 100,
  } as const;
  const { png, rows } = await renderMotionStrip(fox, options);
  expect(rows.map((row) => row.clip)).toEqual(["Run", "Walk"]);
  const { info, data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([240, 200]);
  const colors = new Set<number>();
  for (let i = 0; i < data.length; i += 4) if (data[i + 3]) colors.add(data.readUIntBE(i, 3));
  // Nearest albedo samples of the coat, muzzle and boots in the Fox atlas.
  expect(colors.has(0xdb8729)).toBeTrue();
  expect(colors.has(0xfffaf2)).toBeTrue();
  expect(colors.has(0x533410)).toBeTrue();
  expect(data.subarray(0, data.length / 2)).not.toEqual(data.subarray(data.length / 2));
  expect((await renderMotionStrip(fox, options)).png).toEqual(png);
});

test("invalid motion requests reject unknown selectors and incomplete coverage", async () => {
  const glb = await movingTriangle("node");
  await expect(renderMotionStrip(glb, { clip: "Missing", times: [0] })).rejects.toThrow(
    /Missing.*Move/,
  );
  await expect(renderMotionStrip(glb, { clip: "Move", times: [0, 2] })).rejects.toThrow(
    /outside clip/,
  );
  await expect(
    renderMotionStrip(glb, { clip: "Move", times: [0, 0.25, 0.5, 0.75, 1] }),
  ).rejects.toThrow(/times/);
  await expect(
    renderMotionStrip(glb, { clip: "Move", times: [0], before: glb, width: 1024 }),
  ).rejects.toThrow(/pixels/);
});
