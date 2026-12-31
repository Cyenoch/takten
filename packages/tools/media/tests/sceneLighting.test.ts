import { expect, test } from "bun:test";
import { join } from "node:path";
import { NodeIO } from "@gltf-transform/core";
import { EXTMeshGPUInstancing } from "@gltf-transform/extensions";
import sharp from "sharp";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { readLightProbeData, sampleLightProbe3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { ComponentRegistry } from "@takten/scene";
import { ProjectDocuments } from "@takten/session";
import { temporaryFolder } from "@takten/tools-host";
import { authoring as transform } from "@takten/transform/authoring";
import { authoring as camera } from "../../../features/camera/src/authoring";
import {
  bakeDirectionalShadow,
  bakeLightProbeVolume,
  bakeSceneLighting,
  lightProbeSurfaces,
} from "../src/models/bake";
import { sceneLightingInputs } from "../src/models/sceneLighting";
import { panelModel } from "./maskCoverage";
import { grid } from "./gridFixture";
import { transmissionGrid } from "./transmissionFixture";

const file = "scenes/hall.scene";
const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
  transform,
  camera,
  graphics,
);
const one = { x: 1, y: 1, z: 1 };
const probes = {
  kind: "probe",
  file,
  target: "room",
  size: one,
  resolution: one,
  emitters: [],
} as const;

async function room(root: string, entities: object) {
  await Bun.write(join(root, file), JSON.stringify({ entities }));
  return ProjectDocuments.open(
    { root, assetsDir: join(root, "art") },
    { registry },
    () => undefined,
  );
}

test("the accepted hierarchy selects exact GLB scenes, nested instances and one occurrence's overrides", async () => {
  await using folder = await temporaryFolder("takten-light-inputs-");
  const root = folder.path;
  const { doc, node, attr } = panelModel(0);
  doc
    .createScene("other")
    .addChild(doc.createNode().setMesh(node.getMesh()).setTranslation([98, 0, 0]));
  doc.getRoot().setDefaultScene(doc.getRoot().listScenes()[1]!);
  const batch = doc.createExtension(EXTMeshGPUInstancing).setRequired(true);
  node.setExtension(
    EXTMeshGPUInstancing.EXTENSION_NAME,
    batch
      .createInstancedMesh()
      .setAttribute("TRANSLATION", attr("VEC3", Float32Array.of(1, 0, 0, -2, 0, 0))),
  );
  const bytes = await new NodeIO().registerExtensions([EXTMeshGPUInstancing]).writeBinary(doc);
  await Bun.write(join(root, "art/shell.glb"), bytes);
  await Bun.write(
    join(root, "shell.prefab"),
    JSON.stringify({
      root: "panel",
      entities: {
        panel: {
          Transform3D: { z: 2 },
          Model3D: { source: "shell.glb", scene: "room", castShadow: true },
          SurfaceOverride3D: { slot: "sheet", fields: 1 },
        },
      },
    }),
  );
  const session = await room(root, {
    room: {
      domain: "presentation",
      Transform3D: { x: 10 },
      LightProbeVolume3D: { source: "hall" },
    },
    wing: { Transform3D: { x: 12, scaleX: -2 } },
    east: {
      parent: "wing",
      prefab: "shell",
      overrides: { panel: { SurfaceOverride3D: { tint: "#ff0000" } } },
    },
    west: { prefab: "shell", overrides: { panel: { Transform3D: { x: 9 } } } },
    ignored: { Transform3D: {}, Model3D: { source: "missing.glb" } },
    sun: { Transform3D: { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 }, Light3D: { kind: "directional" } },
  });
  const surfaces = ["east/panel", "west/panel"];
  const result = await sceneLightingInputs(session, { ...probes, surfaces });
  const panel = async (x: number, scale: number) =>
    lightProbeSurfaces(bytes, {
      scene: "room",
      castShadow: true,
      world: { ...affine3D.identity(), m00: scale, m03: x, m23: 2 },
    });
  expect(result.surfaces).toEqual([
    ...(await panel(2, -2)).map((s) => ({ ...s, color: [1, 0, 0] as const })),
    ...(await panel(-1, 1)),
  ]);
  await session.run(
    "component.add",
    {
      file,
      entity: "east/panel",
      component: "Surface3D",
      fields: { slot: "sheet", alphaMode: "mask" },
    },
    "user:author",
  );
  await expect(
    sceneLightingInputs(session, { kind: "shadow", file, target: "sun", surfaces, side: 32 }),
  ).rejects.toThrow(/east\/panel.*sheet.*mask/);
});

test("a replacement samples the original UVs and the texture in the same revision as both GLBs", async () => {
  await using folder = await temporaryFolder("takten-light-map-");
  const root = folder.path;
  const art = join(root, "art");
  await Bun.write(join(art, "west.glb"), await grid(false, 1, 2));
  await Bun.write(join(art, "east.glb"), await grid(false, 2, 2));
  const image = await sharp(Buffer.from([255, 0, 0, 0, 0, 255]), {
    raw: { width: 1, height: 2, channels: 3 },
  })
    .png()
    .toBuffer();
  await Bun.write(join(art, "brick.png"), image);
  await Bun.write(join(art, "glow.avif"), await sharp(image).avif({ lossless: true }).toBuffer());
  const session = await room(root, {
    room: { domain: "presentation", Transform3D: {}, LightProbeVolume3D: { source: "hall" } },
    west: {
      Transform3D: {},
      Model3D: { source: "west.glb" },
      Surface3D: {
        texture: "brick.png",
        emissive: "#ffffff",
        emissiveMap: "glow.avif",
        uvScaleX: 2,
        uvOffsetY: 0.25,
        wrapU: "repeat",
      },
    },
    east: { Transform3D: { x: 2 }, Model3D: { source: "east.glb" } },
  });
  const request = { ...probes, surfaces: ["west", "east"] };
  const { surfaces, sources, revision } = await sceneLightingInputs(session, request);
  expect(Object.keys(sources).sort()).toEqual(["brick.png", "east.glb", "glow.avif", "west.glb"]);
  expect(surfaces[0]?.emissiveMap?.uv).toEqual(surfaces[0]?.texture?.uv);
  expect(surfaces[0]?.texture).toMatchObject({
    width: 1,
    height: 2,
    wrapU: "repeat",
    wrapV: "clamp",
  });
  expect(surfaces[0]?.texture?.uv).toEqual(Float32Array.of(0, 0.75, 2, 0.75, 0, -0.25, 2, -0.25));
  expect(surfaces[0]?.texture?.pixels).toEqual(Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 255));
  await Bun.write(join(art, "east.glb"), await grid(false, 3, 2));
  await expect(
    sceneLightingInputs(session, { ...request, expectedRevision: revision }),
  ).rejects.toThrow(/revision changed/);
});

test("replacing a transmissive GLB slot makes an otherwise unrepresentable occurrence bakeable", async () => {
  await using folder = await temporaryFolder("takten-light-glass-");
  await Bun.write(join(folder.path, "art/window.glb"), await transmissionGrid());
  const session = await room(folder.path, {
    room: { domain: "presentation", Transform3D: {}, LightProbeVolume3D: { source: "hall" } },
    window: { Transform3D: {}, Model3D: { source: "window.glb" } },
  });
  const request = { ...probes, surfaces: ["window"] };
  await expect(sceneLightingInputs(session, request)).rejects.toThrow(
    /window.*Glass.*transmission/,
  );
  await session.run(
    "component.add",
    { file, entity: "window", component: "Surface3D", fields: { slot: "Glass", color: "#ff0000" } },
    "user:author",
  );
  expect((await sceneLightingInputs(session, request)).surfaces[0]?.color).toBe(0xff0000);
});

test("a doorway stays open in the reviewed sun field before and after saving the roof placement", async () => {
  await using folder = await temporaryFolder("takten-light-shadow-");
  const root = folder.path;
  const { doc } = panelModel(0);
  const roof = await new NodeIO().writeBinary(doc);
  await Bun.write(join(root, "art/roof.glb"), roof);
  const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
  const options = { side: 32, bakedTexelSize: 0.125, bakedHeightUnit: 0.0625 };
  const session = await room(root, {
    pivot: { Transform3D: down },
    sun: {
      parent: "pivot",
      Transform3D: {},
      Light3D: {
        kind: "directional",
        bakedTexelSize: options.bakedTexelSize,
        bakedHeightUnit: options.bakedHeightUnit,
      },
    },
    roof: {
      Transform3D: { ...down, x: 1, y: 3 },
      Model3D: { source: "roof.glb", castShadow: true },
    },
    lintel: {
      Transform3D: { ...down, x: -4, y: 3 },
      Model3D: { source: "roof.glb", castShadow: true },
    },
  });
  const request = {
    kind: "shadow",
    file,
    target: "sun",
    surfaces: ["roof", "lintel"],
    side: 32,
  } as const;
  const run = () => bakeSceneLighting({ project: { root }, documents: session }, request);
  const closed = await run();
  await session.run(
    "component.set",
    { file, entity: "roof", component: "Transform3D", fields: { x: 4 } },
    "user:author",
  );
  const open = await run();
  const slab = (x: number) =>
    lightProbeSurfaces(roof, {
      world: { ...affine3D.identity(), m03: x, m13: 3, m11: 0, m12: 1, m21: -1, m22: 0 },
    });
  const expected = await bakeDirectionalShadow(
    [...(await slab(4)), ...(await slab(-4))],
    { x: 0, y: 1, z: 0 },
    options,
  );
  expect(open.bytes).not.toEqual(closed.bytes);
  expect(open.bytes).toEqual(expected);
  await session.save();
  expect((await run()).bytes).toEqual(open.bytes);
});

test("a rotated volume preserves point and spot falloff in metres under uniform parent scale", async () => {
  await using folder = await temporaryFolder("takten-probe-scale-");
  const root = folder.path;
  const session = await room(root, {
    anchor: { Transform3D: { qy: 0.5, qw: Math.sqrt(0.75) } },
    room: {
      parent: "anchor",
      domain: "presentation",
      Transform3D: {},
      LightProbeVolume3D: { source: "hall" },
    },
    wall: {
      Transform3D: { z: -2, scaleX: 5, scaleY: 5 },
      Primitive3D: { kind: "plane" },
      Surface3D: { color: "#ffffff" },
    },
    lamp: { Transform3D: {}, Light3D: { kind: "point", color: "#ff0000", range: 3, intensity: 4 } },
    spot: {
      Transform3D: {},
      Light3D: { kind: "spot", color: "#00ff00", range: 3, intensity: 4, angle: 0.55 },
    },
  });
  const sample = async (scale: number) => {
    const size = { x: 1 / scale, y: 1 / scale, z: 1 / scale };
    const result = await bakeSceneLighting(
      { project: { root }, documents: session },
      { ...probes, surfaces: ["wall"], emitters: ["lamp", "spot"], size },
    );
    const field = readLightProbeData(result.bytes, "hall");
    expect(field.size).toEqual(size);
    return sampleLightProbe3D(field, { x: 0, y: 0, z: 0 }, { x: Math.sqrt(0.75), y: 0, z: -0.5 })
      .irradiance;
  };
  const unit = await sample(1);
  expect(unit.x).toBeGreaterThan(0);
  expect(unit.y).toBeGreaterThan(0);
  for (const scale of [0.5, 2]) {
    await session.run(
      "component.set",
      {
        file,
        entity: "anchor",
        component: "Transform3D",
        fields: { scaleX: scale, scaleY: scale, scaleZ: scale },
      },
      "user:author",
    );
    expect(await sample(scale)).toEqual(unit);
  }
});

test.each([
  { name: "nonuniform scale", parent: { scaleX: 2 }, pose: {} },
  {
    name: "shear with equal axis lengths",
    parent: { scaleX: 2, scaleZ: Math.sqrt(2.5) },
    pose: { qz: Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) },
  },
])("a volume inheriting $name identifies the target and a remedy", async ({ parent, pose }) => {
  await using folder = await temporaryFolder("takten-probe-basis-");
  const root = folder.path;
  const session = await room(root, {
    anchor: { Transform3D: parent },
    room: {
      parent: "anchor",
      domain: "presentation",
      Transform3D: pose,
      LightProbeVolume3D: { source: "hall" },
    },
    wall: { Transform3D: { z: -2 }, Primitive3D: {} },
  });
  await expect(
    bakeSceneLighting({ project: { root }, documents: session }, { ...probes, surfaces: ["wall"] }),
  ).rejects.toThrow(/scenes\/hall\.scene#room.*LightProbeVolume3D.*uniform.*Size \(m\)/);
});

test("a rotated probe reuses only surface capture for a lamp edit and recaptures a changed wall", async () => {
  await using folder = await temporaryFolder("takten-light-probe-");
  const root = folder.path;
  const { doc } = panelModel(0);
  const bytes = await new NodeIO().writeBinary(doc);
  await Bun.write(join(root, "art/wall.glb"), bytes);
  const session = await room(root, {
    wing: { Transform3D: { x: 10, y: 1, z: 3, qy: 1, qw: 0 } },
    room: {
      parent: "wing",
      domain: "presentation",
      Transform3D: {},
      LightProbeVolume3D: { source: "hall" },
    },
    wall: {
      parent: "wing",
      Transform3D: { z: 1 },
      Model3D: { source: "wall.glb", castShadow: true },
      SurfaceOverride3D: { slot: "sheet", fields: 1, tint: "#ff0000" },
    },
    lamp: {
      parent: "wing",
      Transform3D: { z: 0.25 },
      Light3D: { kind: "point", range: 6, intensity: 2 },
    },
    sun: {
      parent: "wing",
      Transform3D: { qy: 1, qw: 0 },
      Light3D: { kind: "directional", intensity: 1 },
    },
    spot: {
      parent: "wing",
      Transform3D: { qy: 1, qw: 0 },
      Light3D: { kind: "spot", range: 4, intensity: 2, angle: 1, penumbra: 0.25 },
    },
  });
  const request = { ...probes, surfaces: ["wall"], emitters: ["lamp", "sun", "spot"] };
  const run = () => bakeSceneLighting({ project: { root }, documents: session }, request);
  const first = await run();
  expect(first).toMatchObject({
    kind: "probe",
    name: "hall",
    geometryHit: false,
    lightingHit: false,
  });
  const wall = await lightProbeSurfaces(bytes, {
    world: { ...affine3D.identity(), m23: 1 },
    castShadow: true,
  });
  const direction = { x: 0, y: 0, z: 1 };
  const origin = { x: 0, y: 0, z: 0 };
  const expected = bakeLightProbeVolume({
    size: one,
    resolution: one,
    surfaces: wall.map((s) => ({ ...s, color: 0xff0000 })),
    lights: [
      { kind: "point", position: { ...origin, z: 0.25 }, range: 6, intensity: 2 },
      { kind: "directional", direction, intensity: 1 },
      {
        kind: "spot",
        position: origin,
        direction,
        range: 4,
        intensity: 2,
        angle: 1,
        penumbra: 0.25,
      },
    ],
  });
  expect(first.bytes).toEqual(expected);
  const sample = (data: Uint8Array) =>
    sampleLightProbe3D(readLightProbeData(data, "hall"), origin, direction).irradiance;
  const red = sample(first.bytes);
  expect(red.x).toBeGreaterThan(0.25);
  expect(red.y).toBe(0);
  await session.run(
    "component.set",
    { file, entity: "lamp", component: "Light3D", fields: { intensity: 9 } },
    "user:author",
  );
  const brighter = await run();
  expect(brighter).toMatchObject({ geometryHit: true, lightingHit: false });
  expect(sample(brighter.bytes).x).toBeGreaterThan(red.x);
  await session.run(
    "component.set",
    { file, entity: "wall", component: "SurfaceOverride3D", fields: { tint: "#0000ff" } },
    "user:author",
  );
  const blue = await run();
  expect(blue).toMatchObject({ geometryHit: false, lightingHit: false });
  expect(sample(blue.bytes).z).toBeGreaterThan(red.x);
  expect(sample(blue.bytes).x).toBe(0);
});
