// bun examples/frostline/scripts/valley.ts
import { createTestGame } from "@takten/build/testing";
import { bakeDocumentMaps3D } from "@takten/build/navigation3d";
import { loadDocuments } from "@takten/scene";
import { Tables } from "@takten/tables";
import { registry } from "../src/authoring";
import { detAtan2, detCos, detHypot, detSin } from "@takten/math";

const root = import.meta.dir + "/../";
const readText = (path: string) => Bun.file(root + path).text();
const game = await createTestGame(import.meta.dir, { record: false });
const { anchors, binPosition, valleyMap, valleyScene, stationScale, relief, elevation } =
  await import("../src/royale/valley");
const map = valleyMap(game.app.get(Tables));
await game.close();

// Broaden the footprint for a 0.5 m outdoor raster while keeping the 3.2 m storey,
// exact riser heights and model/solid alignment. Physical transforms must be rigid.
const station: {
  entities: Record<
    string,
    {
      parent?: string;
      domain?: string;
      Transform3D: Record<string, number>;
      Collider3D?: Record<string, number>;
    }
  >;
} = JSON.parse(await readText("prefabs/station.prefab"));
const overrides: Record<string, unknown> = {};
for (const [key, part] of Object.entries(station.entities)) {
  const Transform3D: Record<string, number> = {};
  for (const axis of ["x", "z"])
    if (part.Transform3D[axis]) Transform3D[axis] = part.Transform3D[axis]! * stationScale;
  if (part.domain && !key.startsWith("light-"))
    Transform3D.scaleX = Transform3D.scaleZ = stationScale;
  const Collider3D: Record<string, number> = {};
  if (part.Collider3D)
    for (const axis of ["x", "z", "hx", "hz"])
      if (part.Collider3D[axis]) Collider3D[axis] = part.Collider3D[axis]! * stationScale;
  if (Object.keys(Transform3D).length || part.Collider3D)
    overrides[key] = {
      ...(Object.keys(Transform3D).length && { Transform3D }),
      ...(part.Collider3D && { Collider3D }),
    };
}
const save = (file: string, data: object) =>
  Bun.write(root + file, JSON.stringify(data, null, 2) + "\n");

const entities: Record<string, unknown> = {
  match: { Transform3D: {} },
  overview: {
    domain: "presentation",
    Transform3D: { y: 400, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 },
    Camera3D: { projection: "orthographic", height: 528, near: 1, far: 500, layerMask: "world" },
  },
  terrain: { Transform3D: {}, StaticTransform3D: {}, RigidBody3D: { type: "fixed" } },
  sky: {
    domain: "presentation",
    Transform3D: {},
    Light3D: { kind: "ambient", intensity: 1.15, color: "#CEE2FF" },
  },
  sun: {
    domain: "presentation",
    Transform3D: { qx: -0.6, qw: 0.8 },
    Light3D: { kind: "directional", intensity: 2.2, color: "#FFF1D6" },
  },
};
function slab(
  key: string,
  x: number,
  z: number,
  width: number,
  depth: number,
  angle: number,
  color: string,
  solid: boolean,
) {
  const y = elevation(z);
  const run = solid ? depth : depth * Math.abs(detCos(angle));
  const pitch = run < 0.001 ? 0 : detAtan2(elevation(z - run / 2) - elevation(z + run / 2), run);
  const qx = detSin(pitch / 2),
    qw = detCos(pitch / 2);
  const scaleZ = solid
    ? depth / detCos(pitch)
    : detHypot(depth * detSin(angle), run / detCos(pitch));
  if (!solid) angle = detAtan2(detSin(angle), detCos(angle) / detCos(pitch));
  const transform = { x, z, y, qx, qw };
  if (solid)
    entities[key] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: transform,
      Collider3D: { y: -0.25, hx: width / 2, hy: 0.25, hz: scaleZ / 2 },
    };
  entities[key + "-surface"] = {
    domain: "presentation",
    Transform3D: {
      ...transform,
      y: y + (solid ? 0 : 0.012),
      qx: qx * detCos(angle / 2),
      qy: qw * detSin(angle / 2),
      qz: qx * detSin(angle / 2),
      qw: qw * detCos(angle / 2),
      scaleX: width,
      scaleY: 0.01,
      scaleZ,
    },
    Primitive3D: { kind: "box", receiveShadow: true },
    Surface3D: { color },
  };
}
for (let i = 1; i < relief.length; i++) {
  const [a] = relief[i - 1]!,
    [b] = relief[i]!;
  slab("snow-" + i, 0, (a + b) / 2, 512, b - a, 0, "#D5E7F0", true);
}
for (const edge of [-1, 1])
  for (const axis of ["x", "z"]) {
    entities[axis + "-rim-" + edge] = {
      parent: "terrain",
      StaticTransform3D: {},
      Transform3D: { [axis]: edge * 255.875, y: 12 },
      Collider3D: { hx: axis === "x" ? 0.125 : 256, hy: 13, hz: axis === "z" ? 0.125 : 256 },
    };
  }
const props: Record<string, string[]> = {
  airfield: ["truck", "barricade", "wreck"],
  depot: ["generator", "tank", "drum"],
  "rail-yard": ["train", "train", "cargo-cover"],
  relay: ["dish", "generator", "watch"],
  sawmill: ["logs", "truck", "logs"],
  clinic: ["truck", "field-cot", "barricade"],
  "north-array": ["dish", "dish", "generator"],
  "tank-farm": ["tank", "tank", "tank"],
  "solar-field": ["solar", "solar", "generator"],
  "ice-lake": ["rock", "logs", "rock"],
};
async function prop(key: string, name: string, x: number, z: number) {
  const { size, pivot, cellSize } = await Bun.file(root + "assets/" + name + ".voxel").json();
  const [hx, hy, hz] = size.map((length: number) => (length * cellSize) / 2);
  const trunk = name === "spruce" || name === "fir";
  const bin = name === "supply-bin";
  const Model3D = { source: name + ".voxel", castShadow: true, receiveShadow: true };
  if (bin)
    entities[key + "-model"] = {
      domain: "presentation",
      parent: key,
      Transform3D: { z: pivot[2] * cellSize - 2 * hz },
      Model3D,
    };
  entities[key] = {
    parent: "terrain",
    StaticTransform3D: {},
    Transform3D: { x, y: elevation(z), z },
    Collider3D: {
      hx: trunk ? 0.35 : hx,
      hy,
      hz: trunk ? 0.35 : hz,
      y: hy,
      z: bin ? -hz : hz - pivot[2] * cellSize,
    },
    ...(!bin && { presentation: { components: { Model3D } } }),
  };
}
for (const site of map.districts) {
  const { id, x, y, z } = site;
  entities[id] = {
    prefab: "prefabs/station",
    overrides: { ...overrides, station: { Transform3D: { x, y, z } } },
  };
  for (const { name, x, y, z } of anchors(site))
    entities[id + "-" + name] = { Transform3D: { x, y, z }, StaticTransform3D: {} };
  for (const [i, name] of props[id]!.entries()) {
    await prop(id + "-yard-" + i, name, x + 24, z - 8 + i * 8);
    await prop(id + "-screen-" + i, ["rock", "fir", "spruce"][i]!, x - 24, z - 7 + i * 6);
  }
  const bin = binPosition(site);
  await prop(id + "-bin", "supply-bin", bin.x, bin.z);
  await prop(id + "-approach", "barricade", x + 7, z + 16);
}
for (const [i, site] of map.outposts.entries()) {
  await prop("post-" + i, "watch", site.x + 9, site.z);
  await prop("post-screen-" + i, "cargo-cover", site.x - 9, site.z + 2);
}
for (const [i, { from, to }] of map.roads.entries()) {
  const dz = to.z - from.z,
    dx = to.x - from.x;
  const stops = [
    from.z,
    ...relief
      .map(([z]) => z)
      .filter((z) => (z - from.z) * (z - to.z) < 0)
      .sort((a, b) => (a - b) * dz),
    to.z,
  ];
  for (let j = 1; j < stops.length; j++) {
    const a = stops[j - 1]!,
      b = stops[j]!,
      z = (a + b) / 2;
    const x = dz ? from.x + ((z - from.z) * dx) / dz : (from.x + to.x) / 2;
    const length = detHypot(dz ? ((b - a) * dx) / dz : dx, b - a);
    slab("road-" + i + "-" + j, x, z, 5, length, detAtan2(dx, dz), "#96AFBE", false);
  }
}
for (let z = -230; z < 256; z += 32)
  for (let x = -232; x < 256; x += 40) {
    if (map.districts.some((d) => Math.abs(d.x - x) < 32 && Math.abs(d.z - z) < 26)) continue;
    if (
      map.roads.some(
        ({ from, to }) =>
          Math.abs((x - from.x) * (to.z - from.z) - (z - from.z) * (to.x - from.x)) <
          6 * detHypot(to.x - from.x, to.z - from.z),
      )
    )
      continue;
    await prop("pine-" + x + "-" + z, "spruce", x, z);
  }
for (const round of [2, 4])
  entities["package-" + round] = {
    Transform3D: {},
    presentation: {
      components: { Model3D: { source: "care-package.voxel", visible: false, castShadow: true } },
    },
  };
await save(valleyScene, { entities });
const { documents } = await loadDocuments({ readText }, registry, [valleyScene]);
const { valley } = bakeDocumentMaps3D(
  [
    {
      name: "valley",
      scene: valleyScene,
      profile: {
        radius: 0.47,
        height: 1.64,
        climb: 0.32,
        slope: 35,
        cellSize: 0.52,
        cellHeight: 0.16,
      },
    },
  ],
  documents,
  registry,
);
await Bun.write(root + "assets/valley.nav.txt", JSON.stringify(valley));
process.stdout.write(valley!.digest + "\n");
