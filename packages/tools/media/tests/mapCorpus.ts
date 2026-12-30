/** Opt-in comparison against the upstream sample packs. See mapCorpus.md. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import {
  createTileSet,
  FLIP_X,
  FLIP_Y,
  parseCell,
  parseTilemap,
  parseTileSet,
  TRANSPOSE,
} from "@takten/tilemap";
import { DataReader } from "@takten/assets";
import { importLdtk, importTiled, readRevision, type ImportResult } from "@takten/tilemap/import";
import { loadProject, type Project } from "@takten/tools-host";
import { mapAtlases } from "../src/maps/atlas";

type Status = ImportResult["coverage"]["status"];
// Map, receipt, layer, cell, image centre in Tiled pixels and square probe size.
// Both object-only maps use the block instance with ID 111.
type Probe = readonly [string, Status, string, number, number, number, number, number];
const probes: Probe[] = [
  ["desert", "blocked", "Ground", 10, 15, 336, 496, 32],
  ["forest/forest", "blocked", "platforms", 23, 6, 376, 104, 16],
  ["hexagonal-mini", "exact", "Ground", 3, 1, 58, 13, 6],
  ["isometric_grass_and_water", "blocked", "Tile Layer 1", 3, 0, 896, 64, 8],
  ["isometric_staggered_grass_and_water", "blocked", "Tile Layer 1", 17, 19, 1152, 320, 8],
  ["orthogonal-outside", "blocked", "Ground", 10, 10, 168, 168, 16],
  ["perspective_walls", "exact", "Walls level 2", 21, 13, 651, 402, 64],
  ["rpg/island", "exact", "Ground", 22, 18, 360, 296, 16],
  ["sewer_automap/rule_001", "converted", "Output_Ground", 3, 1, 84, 36, 24],
  ["sewer_automap/rule_002", "converted", "Output_Ground", 5, 1, 132, 36, 24],
  ["sewer_automap/rule_003", "converted", "Output_Over", 3, 1, 84, 36, 24],
  ["sewer_automap/rule_004", "converted", "Output_Over", 5, 1, 132, 36, 24],
  ["sewer_automap/rule_005", "converted", "Output_Over", 8, 2, 204, 60, 24],
  ["sewer_automap/rule_006", "converted", "Output_Over2", 4, 1, 108, 36, 24],
  ["sewer_automap/rule_007", "converted", "Output_Ground", 2, 4, 60, 108, 24],
  ["sewer_automap/rule_008", "converted", "input_Over", 1, 2, 36, 60, 24],
  ["sewer_automap/rule_009", "converted", "input_Ground", 2, 1, 60, 36, 24],
  ["sewer_automap/sewers", "converted", "set", 4, 5, 108, 132, 24],
  ["sewers", "converted", "Bottom", 1, 0, 36, 12, 24],
  ["sticker-knight/map/sandbox", "blocked", "game", 111, 0, 642, 523, 48],
  ["sticker-knight/map/sandbox2", "exact", "game", 111, 0, 2293, 292, 48],
  ["test_hexagonal_tile_60x60x30", "blocked", "Tile Layer 1", 1, 0, 75, 60, 40],
];

const hash = (bytes: string | Uint8Array) => Bun.SHA256.hash(bytes, "hex");
const tileset = "map.tileset.json";
const cases = new Set<string>();
function report(
  name: string,
  expected: Status,
  coverage: ImportResult["coverage"],
  measurements: object,
) {
  assert(!cases.has(name), name);
  cases.add(name);
  process.stdout.write(JSON.stringify({ name, ...measurements, coverage }) + "\n");
  assert.equal(coverage.status, expected, name);
  for (const item of [...coverage.conversions, ...coverage.differences]) {
    assert(item.where && item.message && item.count > 0, name);
  }
}

function checkPack(path: string, digest: string) {
  const files = new Bun.Glob("**/*.{tmx,tsx,tx,png,ldtk,ldtkl,aseprite}");
  const hashes = Array.from(files.scanSync(path))
    .sort()
    .map((file) => file + ":" + hash(readFileSync(join(path, file))) + "\n");
  assert.equal(hash(hashes.join("")), digest, "Unexpected sample files in " + path);
}

async function tiledCase(project: Project, bin: string, probe: Probe) {
  const [name, status, layerName, x, y, cx, cy, size] = probe;
  const file = name + ".tmj";
  const source = join(project.assetsDir, name + ".tmx");
  const target = join(project.assetsDir, file);
  const reference = join(project.root, "reference.png");
  execFileSync(join(bin, "Tiled"), [
    "--embed-tilesets",
    "--detach-templates",
    "--export-map",
    source,
    target,
  ]);
  execFileSync(join(bin, "tmxrasterizer"), [
    "--ignore-visibility",
    "--no-smoothing",
    "--show-layer",
    layerName,
    source,
    reference,
  ]);
  const text = await Bun.file(target).text();
  assert.equal(JSON.parse(text).tiledversion, "1.12.2");
  const atlas = mapAtlases(project, "converted");
  const { maps, documents, coverage } = await importTiled({
    files: { [file]: text },
    tileset,
    bakeAtlas: atlas.bakeAtlas,
  });
  const outputs = await atlas.render();
  // All eleven sewer examples declare the same keyed atlas, even those showing only rules.
  if (name.startsWith("sewer")) {
    const bytes = outputs[0]?.after;
    assert(bytes instanceof Uint8Array, name);
    const rgba = await sharp(bytes).ensureAlpha().raw().toBuffer();
    assert.equal(
      hash(rgba),
      "350efdca6e5ddeaad5067c61174c2d329319334ce699493b0001d86ed63296fd",
      name,
    );
  }
  const map = maps[0]!;
  const set = createTileSet(parseTileSet(documents[tileset]!, tileset));
  const layer =
    map.path &&
    parseTilemap(documents[map.path]!, map.path).layers.find((l) => l.name === layerName);
  let cell: number;
  if (layer) {
    cell = layer.get(x, y);
    const tile = set.tile(cell);
    const point = set.grid.cellToLocal({ x: 0, y: 0 }, x, y);
    // Tiled places the top vertex of a diamond map at width / 2.
    const origin = name === "isometric_grass_and_water" ? 800 : 0;
    assert.deepEqual(
      [origin + point.x + layer.offsetX + tile.offsetX, point.y + layer.offsetY + tile.offsetY],
      [cx, cy],
      name,
    );
  } else {
    const object = map.objects.find((o) => o.layer === layerName && o.id === String(x));
    assert(object, name);
    assert.deepEqual(
      [object.x, object.y, object.width, object.height, object.data.friction],
      [cx, cy, 96, 96, 0.45],
      name,
    );
    cell = parseCell(object.tile);
  }
  const {
    frame,
    source: { texture },
  } = set.tile(cell);
  const generated = outputs.find((o) => o.path === "assets/" + texture)?.after;
  // A following diamond can overlap the lower half of the frame.
  const shift = set.grid.def.shape === "isometric" ? -size / 2 : 0;
  const crop = {
    left: frame.x + (frame.width - size) / 2,
    top: frame.y + (frame.height - size) / 2 + shift,
    width: size,
    height: size,
  };
  const transform = set.transformOf(cell);
  const sample = (image: Uint8Array | string) => {
    const patch = sharp(image).extract(crop);
    if (transform === FLIP_X) patch.flop();
    else if (transform === (TRANSPOSE | FLIP_Y)) patch.rotate(270);
    else assert.equal(transform, 0, name);
    return patch.ensureAlpha().raw().toBuffer();
  };
  const actual = await sample(
    generated instanceof Uint8Array ? generated : join(project.assetsDir, texture),
  );
  const window = { left: cx - size / 2, top: cy - size / 2 + shift, width: size, height: size };
  const expected = await sharp(reference).extract(window).ensureAlpha().raw().toBuffer();
  const request = atlas.requests.get(texture);
  const raw = request?.colorKey
    ? await sample(join(project.assetsDir, request.images[0]!))
    : undefined;
  let beforeColorKey = 0;
  assert(
    expected.some((value, i) => i % 4 === 3 && value > 0),
    name,
  );
  let different = 0;
  let first;
  for (let i = 0; i < actual.length; i += 4) {
    if (raw && raw.readUInt32BE(i) !== expected.readUInt32BE(i)) beforeColorKey++;
    if (!actual[i + 3] && !expected[i + 3]) continue;
    if (actual.readUInt32BE(i) === expected.readUInt32BE(i)) continue;
    different++;
    first ??= {
      x: window.left + ((i / 4) % size),
      y: window.top + Math.floor(i / 4 / size),
      expected: expected.toString("hex", i, i + 4),
      actual: actual.toString("hex", i, i + 4),
    };
  }
  report(file, status, coverage, {
    layer: layerName,
    ...(layer ? { cell: [x, y] } : { object: x }),
    window,
    ...(raw && { beforeColorKey }),
    different,
    first,
  });
  if (name === "test_hexagonal_tile_60x60x30") {
    assert.equal(different, 606, name);
    for (const [cell, degrees] of [
      ["(1,0)", "60"],
      ["(2,0)", "120"],
    ] as const) {
      assert(
        coverage.differences.some(
          (issue) =>
            issue.where.includes(cell) && issue.message.includes(degrees) && issue.count === 4,
        ),
        name,
      );
    }
  } else assert.equal(different, 0, name);
}

interface LdtkTile {
  px: [number, number];
  src: [number, number];
  f: number;
  a: number;
}
interface Level {
  identifier: string;
  worldX: number;
  worldY: number;
  layerInstances: {
    iid: string;
    __identifier: string;
    __tilesetRelPath: string;
    __gridSize: number;
    __opacity: number;
    __pxTotalOffsetX: number;
    __pxTotalOffsetY: number;
    visible: boolean;
    gridTiles: LdtkTile[];
    autoLayerTiles: LdtkTile[];
  }[];
}

// LDtk stores the final frame rectangle and placement even for random or optional rules.
// Compare the complete stack at each occupied origin, including tiles outside the level.
async function ldtkCase(project: Project, file: string, source: object, level: Level) {
  const atlas = mapAtlases(project, "converted");
  const { documents, maps, coverage } = importLdtk({
    project: file,
    tileset,
    files: { [file]: JSON.stringify({ ...source, levels: [level] }) },
    bakeAtlas: atlas.bakeAtlas,
  });
  const label = file + "/" + level.identifier;
  const map = maps[0]!;
  assert.deepEqual([map.name, map.x, map.y], [level.identifier, level.worldX, level.worldY], label);
  assert(map.path, label);
  const outputs = await atlas.render();
  const baked = outputs[0];
  if (baked) {
    assert(baked.after instanceof Uint8Array);
    const pixels = await sharp(baked.after).ensureAlpha().raw().toBuffer();
    assert.equal(
      hash(pixels),
      "c0dcf3f85230d11e2d04cee706fcad10987fe42f3f30f50c018b2bbebd3318fc",
      label,
    );
  }
  const text = documents[map.path]!;
  const { layers } = parseTilemap(text, map.path);
  const { ids } = readRevision(new DataReader(JSON.parse(text), map.path));
  const sets = new Map(
    Object.entries(documents)
      .filter(([path]) => path.endsWith(".tileset.json"))
      .map(([path, data]) => [path, createTileSet(parseTileSet(data, path))]),
  );
  let count = 0;
  let previous = -1;
  for (const layer of level.layerInstances.toReversed()) {
    const tiles = [...layer.gridTiles, ...layer.autoLayerTiles];
    if (!tiles.length) continue;
    const where = label + "/" + layer.__identifier;
    const stack = layers.filter((_, i) => ids[i]!.startsWith(layer.iid + "/tiles:"));
    const loose = map.objects.filter(
      (object) => object.tile && object.layer === layer.__identifier,
    );
    const size = layer.__gridSize;
    const set = sets.get(stack[0]?.tileset ?? tileset)!;
    assert.deepEqual([set.grid.width, set.grid.height], [size, size], where);
    const texture = layer.__tilesetRelPath.endsWith(".aseprite")
      ? baked!.path.slice("assets/".length)
      : layer.__tilesetRelPath;
    let total = loose.length;
    for (const part of stack) {
      const index = layers.indexOf(part);
      assert(index > previous, where);
      previous = index;
      assert.deepEqual(
        [part.visible, part.tint & 255, part.offsetX, part.offsetY],
        [
          layer.visible,
          Math.round(layer.__opacity * 255),
          layer.__pxTotalOffsetX,
          layer.__pxTotalOffsetY,
        ],
        where,
      );
      for (const chunk of part.chunks.values()) {
        total += chunk.filter(Boolean).length;
      }
    }
    assert.equal(total, tiles.length, where);
    const used = new Map<string, number>();
    for (const {
      px: [x, y],
      src,
      f,
      a,
    } of tiles) {
      const at = where + " (" + x + "," + y + ")";
      const index = used.get(at) ?? 0;
      used.set(at, index + 1);
      let cell;
      if (x % size || y % size) {
        const objects = loose.filter(
          (o) =>
            o.x === x + size / 2 + layer.__pxTotalOffsetX &&
            o.y === y + size / 2 + layer.__pxTotalOffsetY,
        );
        const object = objects[index];
        assert(object, at);
        assert.deepEqual(
          [object.width, object.height, object.visible],
          [size, size, layer.visible],
          at,
        );
        cell = parseCell(object.tile);
      } else {
        cell = stack.map((part) => part.get(x / size, y / size)).filter(Boolean)[index];
        assert(cell, at);
      }
      const tile = set.tile(cell);
      assert.deepEqual(
        [
          tile.source.texture,
          tile.frame.x,
          tile.frame.y,
          tile.frame.width,
          tile.frame.height,
          tile.offsetX,
          tile.offsetY,
          set.transformOf(cell),
          tile.tint & 255,
        ],
        [texture, ...src, size, size, 0, 0, f, Math.round(a * 255)],
        at,
      );
      count++;
    }
  }
  assert(count > 0, label);
  const exact = [
    "AutoLayers_1_basic.ldtk/AutoLayer",
    "AutoLayers_2_stamps.ldtk/Stamps",
    "AutoLayers_4_Assistant.ldtk/Mosaic_demo",
    "Test_file_for_API_showing_all_features.ldtk/Autolayer",
    "Test_file_for_API_showing_all_features.ldtk/Tiles_and_intgrid",
  ];
  report(label, exact.includes(label) ? "exact" : "blocked", coverage, {
    tiles: count,
    loose: map.objects.filter((o) => o.tile).length,
  });
}

const [pack, bin] = process.argv.slice(2);
assert(
  pack && bin,
  "Pass the directory containing both source releases and the Tiled binary directory",
);
const tiled = join(pack, "tiled-1.12.2/examples");
const ldtk = join(pack, "ldtk-1.5.3/app/extraFiles/samples");
checkPack(tiled, "f16dc21f3d0780f62f2464fc6cc4bc73517ccdede1ad903ce85defcf466380cb");
checkPack(ldtk, "0add561399abb1e5675c8326e2ba5c884b88a633a658687b1ec704d38e45dcb7");
const root = mkdtempSync(join(tmpdir(), "takten-map-corpus-"));
try {
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "map-corpus" }));
  await Bun.write(join(root, "src/main.ts"), "");
  const project = await loadProject(root);
  cpSync(ldtk, project.assetsDir, { recursive: true });
  for (const file of Array.from(new Bun.Glob("*.ldtk").scanSync(ldtk)).sort()) {
    if (file === "SeparateLevelFiles.ldtk") continue;
    const source = await Bun.file(join(ldtk, file)).json();
    assert.equal(source.jsonVersion, "1.5.3");
    for (const [i, level] of source.levels.entries()) {
      if (i < 6 || level.identifier === "Shop") await ldtkCase(project, file, source, level);
    }
  }
  cpSync(tiled, project.assetsDir, { recursive: true });
  for (const probe of probes) await tiledCase(project, bin, probe);
  assert.equal(cases.size, 57);
} finally {
  rmSync(root, { recursive: true, force: true });
}
