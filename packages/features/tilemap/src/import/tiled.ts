import type { DataReader } from "@takten/assets";
import { detCos, detSin, multiplyColors, parseColor, WHITE } from "@takten/math";
import { FLIP_X, FLIP_Y, TRANSPOSE, cellSource, cellTransform, formatCell } from "../cell";
import { createGrid, type GridDef } from "../grid";
import { createLayer, type TilemapLayer } from "../map";
import {
  baseName,
  changeSuffix,
  ChunkedCells,
  freeName,
  readIntegers,
  withOpacity,
  type CellBudget,
  type TileSetBuilder,
} from "./builder";
import {
  GID_MASK,
  TiledSource,
  classOf,
  flag,
  list,
  number,
  readColor,
  readPoints,
  readProperties,
  text,
  words,
  type TiledImportOptions,
  type Unsupported,
} from "./tiledSource";
import { TiledTilesets, type TiledTiles } from "./tiledTileset";
import type { ImportedData, ImportedMap, ImportedObject, ImportResult } from "./types";

export type { TiledImportOptions } from "./tiledSource";

const FLIPPED_X = 0x80000000;
const FLIPPED_Y = 0x40000000;
const FLIPPED_DIAGONALLY = 0x20000000;
const ROTATED_120 = 0x10000000;
const MAP_FIELDS =
  words(`backgroundcolor class compressionlevel height hexsidelength infinite layers nextlayerid
  nextobjectid orientation properties staggeraxis staggerindex tiledversion tileheight tilesets tilewidth type version
  width parallaxoriginx parallaxoriginy`);
const MAP_UNSUPPORTED: Unsupported = {
  renderorder: ["right-down", "tiles are drawn right-down, whatever the render order"],
};

const LAYER_FIELDS =
  words(`chunks class compression data draworder encoding height id layers locked name objects
  offsetx offsety opacity properties startx starty tintcolor type visible width x y color image repeatx repeaty
  imagewidth imageheight mode parallaxx parallaxy`);

function readGrid(r: DataReader): GridDef {
  const orientation = r
    .at("orientation")
    .oneOf(["orthogonal", "isometric", "staggered", "hexagonal"]);
  const size = { width: r.at("tilewidth").integer(1), height: r.at("tileheight").integer(1) };
  if (orientation === "orthogonal") return { shape: "square", ...size };
  if (orientation === "isometric") return { shape: "isometric", ...size };
  const index = r.at("staggerindex").oneOf(["odd", "even"]);
  const offset = r.at("staggeraxis").oneOf(["x", "y"]) === "y" ? "Rows" : "Columns";
  const side =
    orientation === "hexagonal" ? r.optional("hexsidelength", (v) => v.integer(0), 0) : 0;
  // Tiled derives each pitch from two equal integer gaps around the straight edge.
  size.width -= (size.width - (offset === "Columns" ? side : 0)) % 2;
  size.height -= (size.height - (offset === "Rows" ? side : 0)) % 2;
  if (size.width < 1 || size.height < 1)
    r.fail("staggered tile dimensions must span at least one pixel");
  if (side >= (offset === "Columns" ? size.width : size.height))
    r.at("hexsidelength").fail("the straight edge must leave room for the two sloping edges");
  return side > 0
    ? { shape: "hexagonal", ...size, offset: `${index}${offset}`, side }
    : { shape: "isometric", ...size, offset: `${index}${offset}` };
}

/** What Tiled calls the formats of `DecompressionStream`. */
const COMPRESSIONS: Readonly<Record<string, string>> = {
  zlib: "deflate",
  gzip: "gzip",
  zstd: "zstd",
};

function decodeBase64(r: DataReader): Uint8Array<ArrayBuffer> {
  const binary = r.parsed(atob);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The blocks of a tile layer that have data: its chunks if the map is infinite, otherwise itself. */
const blocksOf = (layer: DataReader): readonly DataReader[] =>
  layer.has("chunks") ? layer.at("chunks").list() : [layer];

const tilesIn = (block: DataReader): number =>
  block.at("width").integer(1) * block.at("height").integer(1);

/** Decompresses a block of `count` tiles; stops if there are more. */
async function inflate(r: DataReader, compression: string, count: number) {
  const bytes = new Uint8Array(4 * count);
  let length = 0;
  try {
    const stream = new Blob([decodeBase64(r)])
      .stream()
      .pipeThrough(new DecompressionStream(COMPRESSIONS[compression] as CompressionFormat));
    for await (const part of stream) {
      if (length + part.length > bytes.length) {
        throw new Error(`there is more in it than the ${count} tiles (width x height)`);
      }
      bytes.set(part, length);
      length += part.length;
    }
  } catch (cause) {
    r.fail(
      `cannot decompress it with ${compression} here (${cause instanceof Error ? cause.message : String(cause)}); try another tile layer format in the map's properties`,
    );
  }
  return bytes.subarray(0, length);
}

/** The 32-bit numbers of a tile layer or of one of its chunks. */
async function readGids(block: DataReader, layer: DataReader): Promise<Uint32Array> {
  const r = block.at("data");
  const count = tilesIn(block);
  if (text(layer, "encoding") !== "base64") return readIntegers(r, count, 0xffffffff);
  const compression = text(layer, "compression");
  const bytes = compression === "" ? decodeBase64(r) : await inflate(r, compression, count);
  if (bytes.length !== 4 * count) {
    r.fail(`expected ${count} tiles (width x height), got ${bytes.length / 4}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const gids = new Uint32Array(count);
  for (let i = 0; i < count; i++) gids[i] = view.getUint32(4 * i, true);
  return gids;
}

interface TileBinding {
  readonly first: number;
  readonly tiles: TiledTiles;
}

function hexTurn(gid: number): number {
  return (gid & FLIPPED_DIAGONALLY ? 60 : 0) + (gid & ROTATED_120 ? 120 : 0);
}

interface GroupState {
  readonly prefix: string;
  readonly parallax: readonly [number, number];
  readonly x: number;
  readonly y: number;
  readonly tint: number;
  readonly visible: boolean;
}

class MapImporter {
  private readonly name: string;
  private readonly grid: GridDef;
  private readonly hexagonal: boolean;
  private readonly target: TileSetBuilder;
  private readonly tilesets: readonly TileBinding[];
  private readonly layers: TilemapLayer[] = [];
  /** Names of `layers` in the file, where several can have the same, by their own. */
  private readonly givenNames = new Map<string, string>();
  private readonly objects: ImportedObject[] = [];
  private readonly layerIds: string[] = [];
  private readonly visuals: NonNullable<ImportedMap["visuals"]>[number][] = [];
  private readonly layerData: Record<string, ImportedData> = {};

  constructor(
    private readonly source: TiledSource,
    private readonly sets: TiledTilesets,
    private readonly path: string,
    private readonly r: DataReader,
    private readonly budget: CellBudget,
  ) {
    this.name = baseName(path);
    this.grid = readGrid(r);
    this.hexagonal = text(r, "orientation") === "hexagonal";
    this.target = source.output.tilesetFor(this.grid);
    this.tilesets = list(r, "tilesets")
      .map((t) => ({
        first: t.at("firstgid").integer(1, GID_MASK),
        tiles: sets.tileset(t, path, this.target),
      }))
      .sort((a, b) => b.first - a.first);
  }

  async run(): Promise<void> {
    const { r, grid } = this;
    this.source.check(r, this.path, MAP_FIELDS, MAP_UNSUPPORTED);
    await this.readLayers(r.at("layers").list(), {
      prefix: "",
      parallax: [1, 1],
      x: 0,
      y: 0,
      tint: WHITE,
      visible: true,
    });
    const infinite = flag(r, "infinite");
    const size = createGrid(grid).boundsOf(
      0,
      0,
      r.at("width").integer(0),
      r.at("height").integer(0),
    );
    const type = text(r, "class");
    this.source.output.addMap(
      {
        name: this.name,
        path: this.layers.length > 0 ? changeSuffix(this.path, ".tilemap.json") : undefined,
        x: 0,
        y: 0,
        width: infinite ? 0 : size.width,
        height: infinite ? 0 : size.height,
        depth: 0,
        background: readColor(r, "backgroundcolor"),
        data: { ...(type !== "" && { class: type }), ...readProperties(r) },
        layerData: this.layerData,
        ...(this.visuals.length && { visuals: this.visuals }),
        objects: this.objects,
      },
      this.layers,
      this.path,
      this.layerIds,
      this.givenNames,
    );
  }

  private async readLayers(layers: readonly DataReader[], group: GroupState): Promise<void> {
    for (const l of layers) {
      this.budget.claimLayer(l);
      const name = group.prefix + l.at("name").string();
      const type = l.at("type").oneOf(["tilelayer", "objectgroup", "imagelayer", "group"]);
      const layerName = type === "tilelayer" ? freeName(name, this.layers) : name;
      const where = `${this.path} layer "${layerName}"`;
      this.source.check(
        l,
        where,
        type === "imagelayer" ? [...LAYER_FIELDS, "transparentcolor"] : LAYER_FIELDS,
        {},
      );
      const state: GroupState = {
        prefix: type === "group" ? `${name}/` : name,
        parallax: [
          group.parallax[0] * number(l, "parallaxx", 1),
          group.parallax[1] * number(l, "parallaxy", 1),
        ],
        x: group.x + number(l, "offsetx"),
        y: group.y + number(l, "offsety"),
        tint: [
          parseColor(readColor(l, "tintcolor") ?? "#ffffff"),
          withOpacity(number(l, "opacity", 1)),
        ].reduce(multiplyColors, group.tint),
        visible: group.visible && flag(l, "visible", true),
      };
      const data = readProperties(l);
      const blend = text(l, "mode") || "normal";
      const moves = type !== "group" && state.parallax.some((f) => f !== 1);
      if (type === "imagelayer" || blend !== "normal" || moves) {
        const origin = [
          number(this.r, "parallaxoriginx"),
          number(this.r, "parallaxoriginy"),
        ] as const;
        if (blend !== "normal")
          this.source.output.issues.add(
            where,
            `${type} blend "${blend}" is recorded in visuals but draws as normal; precompose the affected layers or set up scene compositing`,
          );
        if (moves)
          this.source.output.issues.add(
            where,
            `effective parallax (${state.parallax}) about (${origin}) is recorded in visuals but the map follows the camera at (1,1); configure a scene backdrop or export at unit parallax`,
          );
        this.visuals.push({
          layer: layerName,
          layersBelow: this.layers.length,
          parallax: state.parallax,
          origin,
          blend,
          offset: [state.x, state.y],
          visible: state.visible,
          tint: state.tint,
          ...(type === "imagelayer" && {
            image: this.source.image(l, this.path, where),
            repeat: [flag(l, "repeatx"), flag(l, "repeaty")] as const,
          }),
        });
      }
      if (type === "tilelayer") this.givenNames.set(layerName, name);
      if (text(l, "class") !== "") data["class"] = l.at("class").string();
      if (Object.keys(data).length > 0) this.layerData[layerName] = data;
      if (type === "imagelayer")
        this.source.output.issues.add(
          where,
          "image placement is recorded in visuals; use a Sprite or TilingSprite to display it",
        );
      else if (type === "group") await this.readLayers(l.at("layers").list(), state);
      else if (type === "tilelayer") await this.readTiles(l, layerName, where, state);
      else this.readObjects(l, name, where, state);
    }
  }

  private async readTiles(
    l: DataReader,
    name: string,
    where: string,
    state: GroupState,
  ): Promise<void> {
    const cells = new ChunkedCells(this.budget, l);
    const turns = new Map<number, string>();
    for (const block of blocksOf(l)) {
      const [left, top, width] = [
        number(block, "x"),
        number(block, "y"),
        block.at("width").integer(1),
      ];
      this.budget.claim(block.at("width"), tilesIn(block));
      const gids = await readGids(block, l);
      for (let i = 0; i < gids.length; i++) {
        const gid = gids[i]!;
        if (!(gid & GID_MASK)) continue;
        const x = left + (i % width),
          y = top + Math.floor(i / width);
        const turn = this.hexagonal ? hexTurn(gid) : 0;
        if (turn === 60 || turn === 120) {
          // Bound diagnostics for large maps: first affected cell and total per angle and layer.
          if (!turns.has(turn)) turns.set(turn, `${where} cell (${x},${y})`);
          this.source.output.issues.add(
            turns.get(turn)!,
            `tile image and collision omit a turn of ${turn} degrees; supply a rotated tile and matching collision polygon`,
          );
        }
        const cell = this.cellOf(gid, where, this.binding(gid));
        if (cell) cells.set(x, y, cell);
      }
    }
    const { x, y, tint, visible } = state;
    const empty = createLayer(name, this.target.path, { offsetX: x, offsetY: y, tint, visible });
    this.layerIds.push(l.has("id") ? "id:" + l.at("id").integer(0) : "name:" + name);
    this.layers.push(cells.into(empty));
  }

  private binding(gid: number) {
    return this.tilesets.find((t) => t.first <= (gid & GID_MASK));
  }

  /** 0 for no tile. Template objects have their own GID namespace. */
  private cellOf(gid: number, where: string, entry: TileBinding | undefined): number {
    const id = gid & GID_MASK;
    if (id === 0) return 0;
    let transform =
      (gid & FLIPPED_X ? FLIP_X : 0) |
      (gid & FLIPPED_Y ? FLIP_Y : 0) |
      (!this.hexagonal && gid & FLIPPED_DIAGONALLY ? TRANSPOSE : 0);
    if (this.hexagonal && hexTurn(gid) === 180) transform ^= FLIP_X | FLIP_Y;
    const cell =
      entry && id >= entry.first ? entry.tiles.cell(id - entry.first, transform) : undefined;
    if (!entry || cell === undefined) {
      this.source.output.issues.add(where, `tile ${id} was left out: no tile set has it`);
      return 0;
    }
    return cell;
  }

  private readObjects(l: DataReader, layer: string, where: string, state: GroupState): void {
    const objects = [...list(l, "objects")];
    // The order in which Tiled draws them.
    if (text(l, "draworder") !== "index") {
      objects.sort((a, b) => a.at("y").number() - b.at("y").number());
    }
    for (const o of objects) this.objects.push(this.readObject(o, layer, where, state));
  }

  private readObject(
    o: DataReader,
    layer: string,
    layerAt: string,
    state: GroupState,
  ): ImportedObject {
    const id = String(o.at("id").integer(0));
    const where = `${layerAt} object ${id}`;
    const instance = this.source.object(o, this.path, where);
    const { template } = instance;
    o = instance.object;
    if (flag(o, "capsule")) this.source.output.issues.add(where, "a capsule became a rectangle");
    const diamond = this.grid.shape === "isometric" && this.grid.offset === undefined;
    // On isometric maps both axes of objects run along the grid, in units of the tile height.
    const along = this.grid.width / this.grid.height / 2;
    const project = (x: number, y: number) => (diamond ? [(x - y) * along, (x + y) / 2] : [x, y]);
    const projectAll = (points: readonly number[]) =>
      points.flatMap((x, i) => (i % 2 === 0 ? project(x, points[i + 1] as number) : []));

    const gid = o.optional("gid", (v) => v.integer(0, 0xffffffff), 0);
    let [width, height] = [number(o, "width"), number(o, "height")];
    let cell = 0,
      turn = 0,
      shiftX = 0,
      shiftY = 0;
    let [x, y] = project(o.at("x").number(), o.at("y").number()) as [number, number];
    let points: readonly number[] = [];
    let shape: ImportedObject["shape"] = "rectangle";
    let pivot: readonly [number, number] = [0, 0];
    if (gid !== 0) {
      shape = "tile";
      const binding =
        instance.tileset && template
          ? {
              first: instance.tileset.at("firstgid").integer(1, GID_MASK),
              tiles: this.sets.tileset(instance.tileset, template, this.target),
            }
          : this.binding(gid);
      pivot = binding?.tiles.alignment ?? (diamond ? [0.5, 1] : [0, 1]);
      // The GID turns the picture about its center, after placing it at the object's anchor.
      const angle = this.hexagonal ? hexTurn(gid) : 0;
      if (angle !== 180) turn = angle;
      cell = this.cellOf(gid, where, binding);
      if (binding && cell) {
        const [w, h] = this.target.sources[cellSource(cell)]!.tileSize!;
        width ||= w;
        height ||= h;
        const halfDiff = cellTransform(cell) & TRANSPOSE ? (height - width) / 2 : 0;
        shiftX = (binding.tiles.shift[0] * width) / w + halfDiff;
        shiftY = (binding.tiles.shift[1] * height) / h + halfDiff;
      }
    } else if (o.has("polygon") || o.has("polyline")) {
      shape = o.has("polygon") ? "polygon" : "polyline";
      points = projectAll(readPoints(o.at(shape)));
    } else if (flag(o, "point")) shape = "point";
    else if (diamond) {
      shape = "polygon";
      points = projectAll([0, 0, width, 0, width, height, 0, height]);
      if (flag(o, "ellipse"))
        this.source.output.issues.add(where, "an ellipse on an isometric map became its box");
    } else if (flag(o, "ellipse")) shape = "ellipse";

    const rotation = (number(o, "rotation") * Math.PI) / 180;
    const data = readProperties(o);
    if (o.has("text")) {
      data["text"] = o.at("text").value;
      this.source.output.issues.add(
        where,
        "a text object became a rectangle with the text in its data",
      );
    }
    if (shape === "rectangle" || shape === "ellipse" || shape === "tile") {
      // Tiled turns objects around their position, the engine around their centre.
      const [dx, dy] = [(0.5 - pivot[0]) * width + shiftX, (0.5 - pivot[1]) * height + shiftY];
      const [cos, sin] = [detCos(rotation), detSin(rotation)];
      x += cos * dx - sin * dy;
      y += sin * dx + cos * dy;
    }
    return {
      layer,
      ...(template && { template }),
      layersBelow: this.layers.length,
      id,
      name: text(o, "name"),
      type: classOf(o),
      shape,
      x: x + state.x,
      y: y + state.y,
      width,
      height,
      rotation: rotation + (turn * Math.PI) / 180,
      points,
      tile: cell ? formatCell(cell) : "",
      visible: state.visible && flag(o, "visible", true),
      tint: multiplyColors(state.tint, withOpacity(number(o, "opacity", 1))),
      data,
    };
  }
}

/**
 * Converts maps and tile sets that Tiled saved as JSON. Every map among the files becomes a `*.tilemap.json` next to
 * it, and all of them share one tile set document per grid. Broken files throw; what has no equivalent is listed in
 * `issues`.
 */
export async function importTiled(options: TiledImportOptions): Promise<ImportResult> {
  const source = new TiledSource(options);
  const sets = new TiledTilesets(source);
  for (const path of Object.keys(options.files)) {
    const r = source.open(path);
    if (text(r, "type") !== "map") continue;
    const budget = source.output.budget();
    // That of infinite maps says nothing: they have chunks.
    if (!flag(r, "infinite")) {
      source.output
        .budget()
        .claim(r.at("width"), r.at("width").integer(0) * r.at("height").integer(0));
    }
    await new MapImporter(source, sets, path, r, budget).run();
  }
  return source.output.done();
}
