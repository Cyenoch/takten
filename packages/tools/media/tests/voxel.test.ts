import { expect, test } from "bun:test";
import { NodeIO } from "@gltf-transform/core";
import { KHRMaterialsEmissiveStrength } from "@gltf-transform/extensions";
import { sampleMotion, type MotionDocument } from "@takten/animation/motion";
import { editVoxel, readVoxel, type VoxelProfile } from "@takten/voxel";
import sharp from "sharp";
import { compileModel } from "../src/models/compile";
import { compileVoxel, measureVoxelGlb } from "../src/models/voxel";
import { applyMotion, inspectMotion } from "../src/models/motion";

function pair(delivery: VoxelProfile = { mode: "exact" }) {
  return readVoxel({
    version: 1,
    size: [2, 1, 1],
    pivot: [0.5, 0, 0],
    cellSize: 1,
    palette: { red: "#ff0000", blue: "#0000ff" },
    order: ["left", "right"],
    parts: {
      left: {
        ops: [{ id: "a", action: "add", color: "red", shape: { kind: "point", at: [0, 0, 0] } }],
      },
      right: {
        ops: [{ id: "b", action: "add", color: "blue", shape: { kind: "point", at: [1, 0, 0] } }],
      },
    },
    delivery,
  });
}

test("two adjacent colored parts share one closed surface and survive the model compiler", async () => {
  const { bytes, cost } = await compileVoxel(pair({ mode: "exact", maxTriangles: 13 }));
  expect(cost).toMatchObject({
    triangles: 12,
    rectangles: 6,
    faces: 10,
    vertices: 24,
    vertexBytes: 768,
    indexBytes: 72,
    geometryBytes: 840,
    glbBytes: bytes.length,
    primitives: 1,
    materials: 1,
  });
  const io = new NodeIO();
  const { json } = await io.binaryToJSON(bytes);
  expect(json.samplers).toMatchObject([
    { minFilter: 9728, magFilter: 9728, wrapS: 33071, wrapT: 33071 },
  ]);
  const root = (await io.readBinary(bytes)).getRoot();
  const png = root.listTextures()[0]!.getImage()!;
  const { info, data } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  expect(cost.pngBytes).toBe(png.length);
  expect(cost.textureBytes).toBe(info.width * info.height * 4);
  expect(data.includes(Buffer.from([255, 0, 0, 255]))).toBeTrue();
  expect(data.includes(Buffer.from([0, 0, 255, 255]))).toBeTrue();
  const result = await compileModel("pair.voxel", bytes);
  expect(result.descriptor.scenes).toEqual(["Model"]);
  expect(result.descriptor.materials).toEqual(["Surface"]);
  expect((await compileVoxel(pair())).bytes).toEqual(bytes);
});

test("voxel GLBs preserve matte bytes and pack same-color finishes in matching atlas texels", async () => {
  const base = pair();
  const matte = await compileVoxel(base);
  const plain = await compileVoxel(
    readVoxel({
      ...base,
      palette: {
        red: { color: "#ff0000", roughness: 1, metalness: 0, emissive: "#000000" },
        blue: "#0000ff",
      },
      delivery: { mode: "exact", ambientOcclusion: { enabled: false } },
    }),
  );
  expect(plain.bytes).toEqual(matte.bytes);
  const io = new NodeIO().registerExtensions([KHRMaterialsEmissiveStrength]);
  const raw = (await io.readBinary(matte.bytes)).getRoot();
  expect(raw.listTextures()).toHaveLength(1);
  expect(raw.listMeshes()[0]!.listPrimitives()[0]!.getAttribute("COLOR_0")).toBeNull();
  const source = readVoxel({
    ...base,
    palette: {
      red: {
        color: "#ffeebb",
        roughness: 0.25,
        metalness: 0.75,
        emissive: "#ff0000",
        emissiveIntensity: 4,
      },
      blue: { color: "#ffeebb", emissive: "#00ff00" },
    },
    delivery: { mode: "exact", ambientOcclusion: { enabled: true } },
  });
  const { bytes, cost } = await compileVoxel(source);
  expect((await compileVoxel(source)).bytes).toEqual(bytes);
  const root = (await io.readBinary(bytes)).getRoot();
  const textures = root.listTextures();
  expect(textures).toHaveLength(3);
  expect(cost.pngBytes).toBe(textures.reduce((n, t) => n + t.getImage()!.byteLength, 0));
  expect(cost.textureBytes).toBe(cost.textureWidth * cost.textureHeight * 12);
  expect(cost.vertexBytes).toBe(cost.vertices * 36);
  expect(cost).toMatchObject(await measureVoxelGlb(bytes));
  const { json } = await io.binaryToJSON(bytes);
  expect(json.samplers).toEqual([{ minFilter: 9728, magFilter: 9728, wrapS: 33071, wrapT: 33071 }]);
  expect(json.materials![0]!.extensions).toMatchObject({
    KHR_materials_emissive_strength: { emissiveStrength: 4 },
  });
  const p = root.listMeshes()[0]!.listPrimitives()[0]!;
  const material = p.getMaterial()!;
  expect(material.getMetallicFactor()).toBe(1);
  expect(material.getEmissiveFactor()).toEqual([1, 1, 1]);
  const ao = p.getAttribute("COLOR_0")!;
  expect(ao.getNormalized()).toBeTrue();
  expect(ao.getArray()).toBeInstanceOf(Uint8Array);
  expect(ao.getType()).toBe("VEC4");
  const roughness = await sharp(material.getMetallicRoughnessTexture()!.getImage()!)
    .raw()
    .toBuffer();
  const emission = await sharp(material.getEmissiveTexture()!.getImage()!).raw().toBuffer();
  const pairs = new Set<string>();
  for (let i = 0; i < roughness.length; i += 4) {
    if (roughness[i + 3])
      pairs.add(
        roughness.subarray(i, i + 4).join(",") + "/" + emission.subarray(i, i + 4).join(","),
      );
  }
  // One quarter linear green encodes to 137 in the sRGB emission atlas.
  expect(pairs).toEqual(new Set(["255,64,191,255/255,0,0,255", "255,255,0,255/0,137,0,255"]));
  expect((await compileModel("pair.voxel", bytes)).descriptor.imageBytes).toBe(cost.textureBytes);
  for (const [key, limit] of [
    ["maxTextureBytes", cost.textureBytes],
    ["maxGeometryBytes", cost.geometryBytes],
  ] as const)
    await expect(
      compileVoxel({ ...source, delivery: { ...source.delivery, [key]: limit - 1 } }),
    ).rejects.toThrow(key);
});

test("only visible voxel finishes add a texture and sub-unit emission needs no strength extension", async () => {
  const io = new NodeIO();
  const base = pair();
  for (const finish of [{ metalness: 0.5 }, { emissive: "#FF8000", emissiveIntensity: 0.5 }]) {
    const { bytes } = await compileVoxel(
      readVoxel({
        ...base,
        palette: {
          ...base.palette,
          red: { color: "#F12345", ...finish },
          unused: { color: "#445566", roughness: 0, emissive: "#ffaa11", emissiveIntensity: 8 },
        },
      }),
    );
    const { json } = await io.binaryToJSON(bytes);
    expect(json.images).toHaveLength(2);
    const material = json.materials![0]!;
    expect(!!material.emissiveTexture).toBe("emissive" in finish);
    expect(!!material.pbrMetallicRoughness?.metallicRoughnessTexture).toBe("metalness" in finish);
    expect(material.extensions?.KHR_materials_emissive_strength).toBeUndefined();
  }
});

test("vertex occlusion is delivered on crevices and on every rig partition", async () => {
  const profile = { mode: "exact", ambientOcclusion: { enabled: true } } as const;
  const io = new NodeIO();
  const { bytes } = await compileVoxel(notch(profile));
  const root = (await io.readBinary(bytes)).getRoot();
  const colors = root.listMeshes()[0]!.listPrimitives()[0]!.getAttribute("COLOR_0")!.getArray()!;
  expect(colors.some((v) => v < 255)).toBeTrue();
  for (const kind of ["parts", "skeleton"] as const) {
    const rig = await compileVoxel(pair(profile), motion(kind));
    const model = (await io.readBinary(rig.bytes)).getRoot();
    for (const mesh of model.listMeshes()) {
      const primitive = mesh.listPrimitives()[0]!;
      expect(primitive.getAttribute("COLOR_0")!.getCount()).toEqual(
        primitive.getAttribute("POSITION")!.getCount(),
      );
    }
    expect(rig.cost.vertexBytes).toEqual(rig.cost.vertices * (kind === "parts" ? 36 : 44));
  }
});

function motion(
  kind: "skeleton" | "parts",
  bindings: Record<string, string> = { left: "root", right: "hinge" },
): MotionDocument {
  return {
    version: 1,
    model: "pair.voxel",
    rig: {
      kind,
      joints: { hinge: { pivot: [1, 0, 0], parent: "root" }, root: { pivot: [0, 0, 0] } },
      bindings,
    },
    sockets: {},
    clips: {},
  };
}

test("a two-joint skin preserves the inner faces, slot order, normalized byte weights and inverse rest matrices", async () => {
  const rig = motion("skeleton");
  const { bytes, cost } = await compileVoxel(pair(), rig);
  expect(cost).toMatchObject({
    triangles: 24,
    staticTriangles: 12,
    contactFaces: 2,
    primitives: 1,
    bindingBytes: 384,
    inverseBindBytes: 128,
    geometryBytes: 2064,
  });
  const root = (await new NodeIO().readBinary(bytes)).getRoot();
  const skin = root.listSkins()[0]!;
  expect(skin.listJoints().map((node) => node.getName())).toEqual(["root", "hinge"]);
  for (const [slot, node] of skin.listJoints().entries()) {
    const inv = skin.getInverseBindMatrices()!.getElement(slot, [] as number[]);
    expect(inv[12]).toBe(slot === 0 ? 0.5 : -0.5);
    expect(node.getWorldTranslation()[0] + inv[12]!).toBe(0);
  }
  const primitive = root.listMeshes()[0]!.listPrimitives()[0]!;
  const pos = primitive.getAttribute("POSITION")!;
  const slots = primitive.getAttribute("JOINTS_0")!;
  const weights = primitive.getAttribute("WEIGHTS_0")!;
  expect(slots.getArray()).toBeInstanceOf(Uint8Array);
  expect(weights.getArray()).toBeInstanceOf(Uint8Array);
  expect(weights.getNormalized()).toBeTrue();
  const contacts = [0, 0];
  for (let i = 0; i < slots.getCount(); i++) {
    const slot = slots.getElement(i, [] as number[])[0]!;
    const x = pos.getElement(i, [] as number[])[0]!;
    expect(weights.getElement(i, [] as number[])).toEqual([1, 0, 0, 0]);
    expect(x).toBeGreaterThanOrEqual(slot - 0.5);
    expect(x).toBeLessThanOrEqual(slot + 0.5);
    if (
      x === 0.5 &&
      primitive.getAttribute("NORMAL")!.getElement(i, [] as number[])[0] === (slot === 0 ? 1 : -1)
    )
      contacts[slot] = contacts[slot]! + 1;
  }
  expect(contacts).toEqual([4, 4]);
  await compileModel("pair.voxel", bytes);
  await expect(compileVoxel(pair({ mode: "fit", maxTriangles: 20 }), rig)).rejects.toThrow(
    /maxTriangles: 24 > 20/,
  );
  await expect(compileVoxel(pair(), motion("skeleton", { left: "root" }))).rejects.toThrow(
    /right.*unbound/,
  );
  expect(
    (await compileVoxel(pair(), motion("skeleton", { left: "root", right: "root" }))).cost
      .triangles,
  ).toBe(12);
});

test("an unbound rigid base stays fixed while the hinged child uses its inverse rest transform", async () => {
  const rig = motion("parts", { right: "hinge" });
  if (rig.rig.kind === "imported") throw new Error("expected voxel rig");
  rig.rig.joints.root!.rotation = [0, 0, 1, 0];
  rig.rig.joints.hinge!.rotation = [0, 1, 0, 0];
  const { bytes, cost } = await compileVoxel(pair(), rig);
  expect(cost).toMatchObject({
    triangles: 24,
    primitives: 2,
    bindingBytes: 0,
    inverseBindBytes: 0,
  });
  const root = (await new NodeIO().readBinary(bytes)).getRoot();
  const child = root.listNodes().find((n) => n.getName() === "hinge")!;
  expect(child.getWorldTranslation()).toEqual([0.5, 0, 0]);
  const x = child.getMesh()!.listPrimitives()[0]!.getAttribute("POSITION")!;
  expect(x.getMin([])[0]).toBe(-1);
  expect(x.getMax([])[0]).toBe(0);
  expect(root.listSkins()).toHaveLength(0);
  expect(
    root
      .listNodes()
      .find((n) => n.getMesh() && n !== child)!
      .getWorldTranslation(),
  ).toEqual([0, 0, 0]);
  await compileModel("pair.voxel", bytes);
});

function notch(delivery: VoxelProfile) {
  return readVoxel({
    version: 1,
    size: [8, 8, 8],
    pivot: [4, 0, 4],
    cellSize: 0.05,
    palette: { red: "#ff0000", blue: "#0000ff" },
    order: ["body", "paint"],
    parts: {
      body: {
        ops: [
          {
            id: "fill",
            action: "add",
            color: "red",
            shape: { kind: "box", min: [0, 0, 0], max: [8, 8, 8] },
          },
          { id: "notch", action: "cut", shape: { kind: "point", at: [0, 0, 0] } },
        ],
      },
      paint: {
        ops: [
          {
            id: "mark",
            action: "paint",
            target: "body",
            color: "blue",
            shape: { kind: "point", at: [1, 0, 0] },
          },
        ],
      },
    },
    delivery,
  });
}

test("fit can restore one corner within budget while keeping the exact export and all quality gates available", async () => {
  const delivery = { mode: "fit", maxTriangles: 12 } as const;
  const fitted = await compileVoxel(notch(delivery));
  expect(fitted.cost).toMatchObject({
    triangles: 12,
    sourceCells: 511,
    cells: 512,
    inferredFaces: 3,
    changedSurfaceColors: 0,
  });
  expect(fitted.sample!(0, 0, -1)).toBe(fitted.grid.cells[1]!);
  expect(fitted.sample!(0, 1, -1)).toBe(fitted.grid.cells[8]!);
  expect(fitted.quality).toMatchObject({
    minIou: 1,
    maxDepthDelta: 1,
    volumeChange: 1 / 512,
    changedCells: [[0, 0, 0]],
  });
  expect(fitted.baseline!.triangles).toBeGreaterThan(12);
  expect(fitted.quality.views).toHaveLength(6);
  expect(fitted.selected).toMatchObject({ width: 2, threshold: "half" });
  const exact = await compileVoxel(notch({ mode: "exact" }));
  expect(exact.cost.cells).toBe(511);
  expect(exact.cost.triangles).toBe(fitted.baseline!.triangles);
  for (const extra of [
    { mode: "exact" } as const,
    { maxDepthDelta: 0 },
    { maxVolumeChange: 0 },
    { protectParts: ["paint"] },
    { clearances: [{ min: [0, 0, 0], max: [1, 1, 1] }] } as const,
    { fitRegions: [{ min: [1, 0, 0], max: [8, 8, 8] }] } as const,
  ]) {
    await expect(compileVoxel(notch({ ...delivery, ...extra }))).rejects.toThrow(/BUDGET_UNMET/);
  }
});

test("each final byte ceiling is inclusive and is checked independently", async () => {
  const { cost } = await compileVoxel(pair());
  const profile = {
    mode: "exact",
    maxTextureBytes: cost.textureBytes,
    maxGeometryBytes: cost.geometryBytes,
  } as const;
  expect((await compileVoxel(pair(profile))).cost.triangles).toBe(12);
  for (const key of ["maxTextureBytes", "maxGeometryBytes"] as const) {
    await expect(compileVoxel(pair({ ...profile, [key]: profile[key] - 1 }))).rejects.toThrow(key);
  }
  await expect(compileVoxel(pair({ mode: "fit", maxTriangles: 11 }))).rejects.toThrow(
    /lower bound 12/,
  );
});

test("every face center of an asymmetric painted box hits its own sRGB texel with copied corners", async () => {
  const size = [4, 3, 2];
  const palette: Record<string, string> = {};
  const ops = Array.from({ length: 24 }, (_, i) => {
    const id = "c" + i;
    palette[id] = "#" + (0x100000 + i).toString(16);
    return {
      id,
      color: id,
      action: "add",
      shape: { kind: "point", at: [i % 4, Math.floor(i / 4) % 3, Math.floor(i / 12)] },
    };
  });
  const doc = readVoxel({
    version: 1,
    size,
    cellSize: 0.5,
    pivot: [1.5, 0, 0.5],
    palette,
    order: ["box"],
    parts: { box: { ops } },
  });
  const { bytes, cost } = await compileVoxel(doc);
  expect(cost).toMatchObject({ triangles: 12, faces: 52, charts: 6 });
  const root = (await new NodeIO().readBinary(bytes)).getRoot();
  const primitive = root.listMeshes()[0]!.listPrimitives()[0]!;
  const pos = primitive.getAttribute("POSITION")!;
  const uv = primitive.getAttribute("TEXCOORD_0")!;
  const normal = primitive.getAttribute("NORMAL")!;
  const { info, data } = await sharp(root.listTextures()[0]!.getImage()!)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixel = (x: number, y: number) => data[(x + y * info.width) * info.channels + 2];
  let checked = 0;
  for (let axis = 0; axis < 3; axis++)
    for (const sign of [-1, 1]) {
      const a = (axis + 1) % 3,
        b = (axis + 2) % 3;
      const corners = Array.from({ length: pos.getCount() }, (_, i) => i).filter(
        (i) => normal.getElement(i, [] as number[])[axis] === sign,
      );
      expect(corners).toHaveLength(4);
      for (let x = 0; x < size[a]!; x++)
        for (let y = 0; y < size[b]!; y++) {
          const cell = [0, 0, 0];
          cell[axis] = sign > 0 ? size[axis]! - 1 : 0;
          cell[a] = x;
          cell[b] = y;
          let u = 0,
            v = 0;
          for (const index of corners) {
            const edge = pos
              .getElement(index, [] as number[])
              .map((n, i) => n / doc.cellSize + doc.pivot[i]!);
            expect(edge[axis]).toBe(sign > 0 ? size[axis]! : 0);
            const tx = (x + 0.5) / size[a]!,
              ty = (y + 0.5) / size[b]!;
            const factor = (edge[a] ? tx : 1 - tx) * (edge[b] ? ty : 1 - ty);
            const texel = uv.getElement(index, [] as number[]);
            u += texel[0]! * factor;
            v += texel[1]! * factor;
          }
          const col = Math.floor(u * info.width),
            row = Math.floor(v * info.height);
          const expected = cell[0]! + 4 * cell[1]! + 12 * cell[2]!;
          expect(pixel(col, row)).toBe(expected);
          const di = x === 0 ? -sign : x === size[a]! - 1 ? sign : 0;
          const dj = y === 0 ? 1 : y === size[b]! - 1 ? -1 : 0;
          expect(pixel(col + di, row + dj)).toBe(expected);
          checked++;
        }
    }
  expect(checked).toBe(52);
});

test("the courier elbow channel resolves to the emitted joint and the delivered grip reaches the authored landmark", async () => {
  function box(min: number[], max: number[]) {
    return {
      ops: [{ id: "fill", action: "add", color: "gold", shape: { kind: "box", min, max } }],
    };
  }
  const doc = readVoxel({
    version: 1,
    size: [20, 20, 10],
    pivot: [10, 0, 5],
    cellSize: 0.05,
    palette: { gold: "#e0ae67" },
    order: ["torso", "upper", "lower"],
    parts: {
      torso: box([7, 5, 3], [13, 16, 7]),
      upper: box([5, 11, 4], [7, 15, 6]),
      lower: box([5, 7, 4], [7, 11, 6]),
    },
  });
  const swing: MotionDocument = {
    version: 1,
    model: "models/courier.voxel",
    rig: {
      kind: "skeleton",
      joints: {
        body: { pivot: [10, 5, 5] },
        "shoulder.right": { parent: "body", pivot: [6, 15, 5] },
        "elbow.right": { parent: "shoulder.right", pivot: [6, 11, 5] },
      },
      bindings: { torso: "body", upper: "shoulder.right", lower: "elbow.right" },
    },
    sockets: { grip: { target: "elbow.right", translation: [0, -0.2, 0] } },
    clips: {
      swing: {
        name: "Swing",
        scene: "Model",
        duration: 1,
        tracks: [
          {
            target: "elbow.right",
            path: "rotation",
            interpolation: "LINEAR",
            keys: [
              { time: 0, value: [0, 0, 0, 1] },
              { time: 0.25, value: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2] },
              { time: 1, value: [0, 0, 0, 1] },
            ],
          },
        ],
      },
    },
  };
  const base = await compileVoxel(doc, swing);
  const { bytes: animated } = await applyMotion(base.bytes, swing);
  const actual = await measureVoxelGlb(animated);
  expect(actual.animationBytes).toBe(60);
  expect(actual.geometryBytes).toBe(base.cost.geometryBytes);
  expect(actual.glbBytes).toBe(animated.byteLength);
  const readback = await inspectMotion(animated, "courier.glb");
  expect(readback.targets["elbow.right"]!.skins[0]!.slot).toBe(2);
  const pose = sampleMotion({ ...swing, rig: readback.rig, clips: readback.clips }, "Swing", 0.25);
  expect(pose.sockets.grip!.m03).toBeCloseTo(-0.2, 6);
  expect(pose.sockets.grip!.m13).toBeCloseTo(0.55, 6);
  expect(pose.sockets.grip!.m23).toBeCloseTo(0.2, 6);
  expect((await compileModel("courier.voxel", animated)).descriptor.clips).toEqual([
    { name: "Swing", duration: 1 },
  ]);
});

test("fitting reduces only an eligible fixed plinth, preserving the separate moving part and its support", async () => {
  const source = notch({ mode: "exact" });
  const solid = readVoxel({
    ...source,
    size: [8, 9, 8],
    order: [...source.order, "lid"],
    parts: {
      ...source.parts,
      lid: {
        ops: [
          {
            id: "raise",
            action: "add",
            color: "blue",
            shape: { kind: "box", min: [0, 8, 0], max: [8, 9, 8] },
          },
        ],
      },
    },
    delivery: {
      mode: "fit",
      fitRegions: [{ min: [0, 0, 0], max: [8, 8, 8] }],
      maxTriangles: 24,
      contacts: [{ a: "body", b: "lid", minFaces: 64 }],
    },
  });
  const result = await compileVoxel(solid, motion("parts", { lid: "hinge" }));
  expect(result.cost).toMatchObject({ triangles: 24, primitives: 2, contactFaces: 128 });
  expect(result.quality.changedCells).toEqual([[0, 0, 0]]);
  await expect(
    compileVoxel(solid, motion("parts", { body: "root", lid: "hinge" })),
  ).rejects.toThrow(/BUDGET_UNMET/);
});

test("a nonmonotone search rejects mergers and reports the cheapest shape that kept the components", async () => {
  const doc = readVoxel({
    version: 1,
    size: [8, 1, 1],
    cellSize: 1,
    pivot: [0, 0, 0],
    palette: { a: "#ee9933" },
    order: ["blocks"],
    parts: {
      blocks: {
        ops: [
          {
            id: "row",
            action: "add",
            color: "a",
            shape: {
              kind: "runs",
              runs: [
                [0, 0, 0, 3],
                [0, 0, 4, 5],
                [0, 0, 6, 8],
              ],
            },
          },
        ],
      },
    },
    delivery: { mode: "fit", maxTriangles: 12, minIou: 0, maxVolumeChange: 1, maxDepthDelta: 8 },
  });
  await expect(compileVoxel(doc)).rejects.toMatchObject({
    code: "BUDGET_UNMET",
    report: {
      lowerBound: 12,
      baseline: { triangles: 36 },
      cheapest: { triangles: 36 },
      attempts: expect.arrayContaining(
        [2, 3, 4].map((width) =>
          expect.objectContaining({
            width,
            threshold: "half",
            gates: expect.arrayContaining(["components"]),
          }),
        ),
      ),
    },
  });
});

test("a missing enclosed air cell fails even with permissive numerical quality limits", async () => {
  const doc = notch({
    mode: "fit",
    maxTriangles: 12,
    maxVolumeChange: 1,
    minIou: 0,
    maxDepthDelta: 8,
  });
  const shell = readVoxel({
    ...doc,
    parts: {
      ...doc.parts,
      body: {
        ops: [
          doc.parts.body!.ops[0],
          { id: "void", action: "cut", shape: { kind: "point", at: [3, 3, 3] } },
        ],
      },
    },
  });
  await expect(compileVoxel(shell)).rejects.toThrow(/cavities/);
});

test("a rigid lid keeps the contact pivot and clears the fixed body throughout the sampled bend", async () => {
  const rig = motion("parts", { right: "hinge" });
  rig.clips.open = {
    scene: "Model",
    duration: 1,
    name: "Open",
    tracks: [
      {
        path: "rotation",
        target: "hinge",
        interpolation: "LINEAR",
        keys: [
          { time: 0, value: [0, 0, 0, 1] },
          { time: 1, value: [0, 0, -Math.SQRT1_2, Math.SQRT1_2] },
        ],
      },
    ],
  };
  const rest = await compileVoxel(pair(), rig);
  const { bytes } = await applyMotion(rest.bytes, rig);
  const readback = await inspectMotion(bytes, "lid.glb");
  const root = (await new NodeIO().readBinary(bytes)).getRoot();
  const lid = root.listNodes().find((node) => node.getName() === "hinge")!;
  const vertices = lid.getMesh()!.listPrimitives()[0]!.getAttribute("POSITION")!;
  const doc = { ...rig, rig: readback.rig, clips: readback.clips };
  for (let frame = 0; frame <= 60; frame++) {
    const world = sampleMotion(doc, "Open", frame / 60).world.hinge!;
    expect(world.m03).toBeCloseTo(0.5, 6);
    expect(world.m13).toBeCloseTo(0, 6);
    for (let i = 0; i < vertices.getCount(); i++) {
      const [x, y, z] = vertices.getElement(i, [] as number[]);
      expect(world.m00 * x! + world.m01 * y! + world.m02 * z! + world.m03).toBeGreaterThanOrEqual(
        0.5 - 1e-6,
      );
    }
    if (frame === 60) expect(world.m10).toBeCloseTo(-1, 6);
  }
});

test("a valid GLB with another box's paint fails readback against the intended payload", async () => {
  const first = await compileVoxel(pair());
  const changed = await compileVoxel({ ...pair(), palette: { red: "#00FF00", blue: "#0000FF" } });
  const original = (await new NodeIO().readBinary(first.bytes)).getRoot();
  await expect(measureVoxelGlb(changed.bytes, original)).rejects.toThrow(
    /texture readback mismatch/,
  );
});

test("a painted decal follows its geometric owner after a pivot-preserving trim and a palette edit", async () => {
  const plain = pair();
  const padded = readVoxel({
    ...plain,
    size: [6, 5, 5],
    pivot: [2.5, 2, 2],
    order: [...plain.order, "decal"],
    parts: {
      left: { ...plain.parts.left, offset: [2, 2, 2] },
      right: { ...plain.parts.right, offset: [2, 2, 2] },
      decal: {
        offset: [2, 2, 2],
        ops: [
          {
            id: "dye",
            action: "paint",
            target: "right",
            color: "red",
            shape: { kind: "point", at: [1, 0, 0] },
          },
        ],
      },
    },
  });
  const shifted = motion("skeleton");
  if (shifted.rig.kind === "imported") throw new Error("expected voxel rig");
  shifted.rig.joints.root!.pivot = [2, 2, 2];
  shifted.rig.joints.hinge!.pivot = [3, 2, 2];
  const before = await compileVoxel(padded, shifted);
  const trimmed = editVoxel(padded, { changes: [{ kind: "trim" }] });
  const after = await compileVoxel(trimmed, motion("skeleton"));
  expect(trimmed.pivot).toEqual(plain.pivot);
  expect(after.bytes).toEqual(before.bytes);
  expect(after.cost.charts).toBe(1);
  const changed = editVoxel(trimmed, {
    changes: [{ kind: "swatch", id: "red", color: "#12CD56" }],
  });
  const repainted = await compileVoxel(changed, motion("skeleton"));
  expect(repainted.cost.bindingBytes).toBe(after.cost.bindingBytes);
  const root = (await new NodeIO().readBinary(repainted.bytes)).getRoot();
  const { data } = await sharp(root.listTextures()[0]!.getImage()!)
    .raw()
    .toBuffer({ resolveWithObject: true });
  expect([...data.subarray(0, 4)]).toEqual([0x12, 0xcd, 0x56, 255]);
  await expect(
    compileVoxel(changed, motion("skeleton", { left: "root", missing: "hinge" })),
  ).rejects.toThrow(/bindings.missing/);
});

test("interruption returns incomplete search evidence and no deliverable", async () => {
  const controller = new AbortController();
  const pending = compileVoxel(
    notch({ mode: "fit", maxTriangles: 12 }),
    undefined,
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError", report: { complete: false } });
});

test("a rigid pivot too distant to retain distinct float32 vertices fails at that joint", async () => {
  const rig = motion("parts", { right: "hinge" });
  if (rig.rig.kind === "imported") throw new Error("expected voxel rig");
  rig.rig.joints.hinge!.pivot = [100000000, 0, 0];
  await expect(compileVoxel(pair(), rig)).rejects.toThrow(/hinge.*float32/);
});

test("rigid float32 rounding can move a whole part without collapsing its triangles", async () => {
  const rig = motion("parts", { left: "hinge", right: "hinge" });
  if (rig.rig.kind === "imported") throw new Error("expected voxel rig");
  rig.rig.joints.hinge!.pivot = [8388610.5, 0, 0];
  await expect(compileVoxel(pair(), rig)).rejects.toThrow(/hinge.*float32.*vertex.*0\.5 m/);
});

test("skinning rejects a rounded inverse bind that displaces vertices from their rest positions", async () => {
  const rig = motion("skeleton", { left: "hinge", right: "hinge" });
  if (rig.rig.kind === "imported") throw new Error("expected voxel rig");
  rig.rig.joints.hinge!.pivot = [100000000, 2, 2];
  const doc = readVoxel({ ...pair(), size: [6, 5, 5], pivot: [2.5, 2, 2] });
  await expect(compileVoxel(doc, rig)).rejects.toThrow(
    /rig\.joints\.hinge\.pivot.*float32.*vertex.*\[.*\].*2\.5 m/,
  );
  rig.rig.joints.root!.rotation = [0, 0, Math.SQRT1_2, Math.SQRT1_2];
  rig.rig.joints.hinge!.pivot = [3, 2, 2];
  rig.rig.joints.hinge!.rotation = [0, 0.5, 0, Math.sqrt(0.75)];
  const { bytes } = await compileVoxel(doc, rig);
  const skin = (await new NodeIO().readBinary(bytes)).getRoot().listSkins()[0]!;
  const world = skin.listJoints()[1]!.getWorldMatrix();
  const inverse = skin.getInverseBindMatrices()!.getElement(1, [] as number[]);
  for (let row = 0; row < 3; row++) {
    const offset =
      world[row]! * inverse[12]! +
      world[row + 4]! * inverse[13]! +
      world[row + 8]! * inverse[14]! +
      world[row + 12]!;
    expect(offset).toBeCloseTo(0, 6);
  }
});
