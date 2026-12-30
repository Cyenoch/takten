import { DataReader } from "@takten/assets";
import { detCos, detSin, multiplyColors, parseColor, WHITE } from "@takten/math";

import { FLIP_X, FLIP_Y, MAX_ATLAS_CELLS, TRANSPOSE, formatCell, packCell } from "../cell";
import { createGrid, type GridDef } from "../grid";
import { createLayer, type TilemapLayer } from "../map";
import type { TerrainMatch, TileDef, TileTerrainDef, TileValue } from "../tilesetDef";
import {
  baseName,
  changeSuffix,
  ChunkedCells,
  freeName,
  ImportOutput,
  MAX_TILE,
  readIntegers,
  resolvePath,
  SOLID,
  tileCell,
  withOffset,
  withOpacity,
  type CellBudget,
  type Mutable,
  type TileSetBuilder,
} from "./builder";
import type {
  ImportedData,
  ImportedMap,
  ImportedObject,
  ImportOptions,
  ImportResult,
} from "./types";

export interface TiledImportOptions extends ImportOptions {
  /**
   * Text of the maps (`*.tmj`, `*.json`) and of the external tile sets they use (`*.tsj`), by path. For `rock.tsx` in
   * a map, export it and give `rock.tsj`. Image paths are resolved against these, so use paths as the game's assets
   * have them.
   */
  readonly files: Readonly<Record<string, string>>;
  /** Path for the tile set document that all maps share, e.g. "caves.tileset.json". */
  readonly tileset: string;
}

/** Tiled can keep XML references in a JSON map or template. */
function tilesetPath(owner: string, source: string) {
  return resolvePath(owner, source).replace(/\.tsx$/i, ".tsj");
}

/** What a field is when the engine needs nothing for it, and what to report otherwise. */
type Unsupported = Readonly<Record<string, readonly [normal: unknown, message: string]>>;

const FLIPPED_X = 0x80000000;
const FLIPPED_Y = 0x40000000;
const FLIPPED_DIAGONALLY = 0x20000000;
const ROTATED_120 = 0x10000000;
const GID_MASK = 0x0fffffff;

const MAP_FIELDS =
  words(`backgroundcolor class compressionlevel height hexsidelength infinite layers nextlayerid
  nextobjectid orientation properties staggeraxis staggerindex tiledversion tileheight tilesets tilewidth type version
  width`);
const MAP_UNSUPPORTED: Unsupported = {
  renderorder: ["right-down", "tiles are drawn right-down, whatever the render order"],
  parallaxoriginx: [0, "the parallax origin was left out"],
  parallaxoriginy: [0, "the parallax origin was left out"],
};

const LAYER_FIELDS =
  words(`chunks class compression data draworder encoding height id layers locked name objects
  offsetx offsety opacity properties startx starty tintcolor type visible width x y color image repeatx repeaty`);
const LAYER_UNSUPPORTED: Unsupported = {
  parallaxx: [
    1,
    "parallax is recorded in visuals; add the Parallax component to the layer's entity",
  ],
  parallaxy: [
    1,
    "parallax is recorded in visuals; add the Parallax component to the layer's entity",
  ],
  mode: [
    "normal",
    "the blend mode is recorded in visuals; add the Blend component to the layer's entity",
  ],
};

const OBJECT_FIELDS =
  words(`class ellipse gid height id name opacity point polygon polyline properties rotation text
  type visible width x y`);
const OBJECT_UNSUPPORTED: Unsupported = {
  capsule: [false, "a capsule became a rectangle"],
};

const TILESET_FIELDS =
  words(`backgroundcolor class columns firstgid grid image imageheight imagewidth margin name
  objectalignment source spacing tilecount tiledversion tileheight tileoffset tiles tilewidth type version
  wangsets`);
const TILESET_UNSUPPORTED: Unsupported = {
  fillmode: ["stretch", "the fill mode was left out"],
  properties: [[], "properties of the tile set itself were left out"],
  terrains: [
    [],
    "terrains from before Tiled 1.5 were left out; open and save the file in a newer version",
  ],
  tilerendersize: ["tile", "tiles are drawn in their own size, not in that of the grid"],
  transformations: [
    { hflip: false, vflip: false, rotate: false, preferuntransformed: false },
    "terrains do not flip or rotate tiles by themselves; add alternatives for that",
  ],
  transparentcolor: ["", "a transparent color was left out; use an image with transparency"],
};

const TILE_FIELDS =
  words(`animation class id image imageheight imagewidth objectgroup probability properties type x y
  width height`);
const TILE_UNSUPPORTED: Unsupported = {
  terrain: [undefined, "terrains from before Tiled 1.5 were left out"],
};

/** Where an object's position is in its picture, as a part of the size. */
const ALIGNMENTS: Readonly<Record<string, readonly [number, number]>> = {
  topleft: [0, 0],
  top: [0.5, 0],
  topright: [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  bottomleft: [0, 1],
  bottom: [0.5, 1],
  bottomright: [1, 1],
};

function words(text: string): readonly string[] {
  return text.split(/\s+/);
}

const text = (r: DataReader, key: string): string => r.optional(key, (v) => v.string(), "");
const number = (r: DataReader, key: string, fallback = 0): number =>
  r.optional(key, (v) => v.number(), fallback);
const flag = (r: DataReader, key: string, fallback = false): boolean =>
  r.optional(key, (v) => v.boolean(), fallback);
const list = (r: DataReader, key: string): readonly DataReader[] =>
  r.optional(key, (v) => v.list(), []);
const classOf = (r: DataReader): string => text(r, "type") || text(r, "class");

const readPoints = (r: DataReader): number[] =>
  r.list().flatMap((p) => [p.at("x").number(), p.at("y").number()]);

function readProperties(r: DataReader): Record<string, unknown> {
  return Object.fromEntries(
    list(r, "properties").map((p) => [p.at("name").string(), p.at("value").value]),
  );
}

/** Tiled writes the alpha first: "#aarrggbb". */
function readColor(r: DataReader, key: string): string | undefined {
  const color = text(r, key).replace("#", "").toLowerCase();
  if (color === "") return undefined;
  return color.length === 8 ? `#${color.slice(2)}${color.slice(0, 2)}` : `#${color}`;
}

function readGrid(r: DataReader): GridDef {
  const orientation = r
    .at("orientation")
    .oneOf(["orthogonal", "isometric", "staggered", "hexagonal"]);
  const size = { width: r.at("tilewidth").integer(1), height: r.at("tileheight").integer(1) };
  if (orientation === "orthogonal") return { shape: "square", ...size };
  if (orientation === "isometric") return { shape: "isometric", ...size };
  const index = r.at("staggerindex").oneOf(["odd", "even"]);
  const offset = r.at("staggeraxis").oneOf(["x", "y"]) === "y" ? "Rows" : "Columns";
  const side = number(r, "hexsidelength");
  return orientation === "hexagonal" && side > 0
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

/** The tiles of one Tiled tile set in the document. */
interface TiledTiles {
  readonly name: string;
  /** Undefined for a number without a tile. */
  cell(tile: number, transform: number): number | undefined;
  readonly alignment: readonly [number, number] | undefined;
  isSquare(tile: number): boolean;
}

interface GroupState {
  readonly prefix: string;
  readonly parallax: readonly [number, number];
  readonly x: number;
  readonly y: number;
  readonly tint: number;
  readonly visible: boolean;
}

class TiledImporter {
  private readonly output: ImportOutput;
  private readonly tilesets = new Map<string, TiledTiles>();

  constructor(private readonly options: TiledImportOptions) {
    this.output = new ImportOutput(options, "tiled");
  }

  async run(): Promise<ImportResult> {
    for (const path of Object.keys(this.options.files)) {
      const r = this.open(path);
      if (text(r, "type") !== "map") continue;
      const budget = this.output.budget();
      // That of infinite maps says nothing: they have chunks.
      if (!flag(r, "infinite")) {
        this.output
          .budget()
          .claim(r.at("width"), r.at("width").integer(0) * r.at("height").integer(0));
      }
      await new MapImporter(this, this.output, path, r, budget).run();
    }
    return this.output.done();
  }

  open(path: string): DataReader {
    const file = this.options.files[path];
    if (file === undefined)
      throw new Error(`[tilemap] the import needs "${path}"; add it to \`files\``);
    return new DataReader(JSON.parse(file), `"${path}"`);
  }

  /** Reports every field that is neither converted nor harmless, including those of later versions of Tiled. */
  check(r: DataReader, where: string, known: readonly string[], unsupported: Unsupported): void {
    for (const [key, value] of Object.entries(r.value as object)) {
      if (known.includes(key)) continue;
      const rule = unsupported[key];
      if (!rule)
        this.output.issues.add(where, `"${key}" was left out: the importer does not know it`);
      else if (JSON.stringify(value) !== JSON.stringify(rule[0]))
        this.output.issues.add(where, rule[1]);
    }
  }

  tileset(entry: DataReader, mapPath: string, target: TileSetBuilder): TiledTiles {
    const source = text(entry, "source");
    const path = source === "" ? mapPath : tilesetPath(mapPath, source);
    const r = source === "" ? entry : this.open(path);
    const key = `${target.path}|${path}|${source === "" ? entry.at("firstgid").integer(1) : ""}`;
    let tiles = this.tilesets.get(key);
    if (!tiles) {
      tiles = this.readTileset(r, path, key, target);
      this.tilesets.set(key, tiles);
    }
    return tiles;
  }

  private readTileset(
    r: DataReader,
    path: string,
    key: string,
    target: TileSetBuilder,
  ): TiledTiles {
    const { issues } = this.output;
    const name = r.at("name").string();
    const where = `tile set "${name}"`;
    const bake = this.options.bakeAtlas;
    const colorKey = readColor(r, "transparentcolor");
    this.check(
      r,
      where,
      bake && r.has("image") ? [...TILESET_FIELDS, "transparentcolor"] : TILESET_FIELDS,
      TILESET_UNSUPPORTED,
    );
    const width = r.at("tilewidth").integer(1);
    const height = r.at("tileheight").integer(1);
    const columns = r.optional("columns", (v) => v.integer(0, MAX_ATLAS_CELLS), 0);
    const count = r.at("tilecount").integer(0, MAX_TILE + 1);
    const shift: readonly [number, number] = r.optional(
      "tileoffset",
      (o) => [o.at("x").number(), o.at("y").number()],
      [0, 0],
    );
    const isometricShapes = r.optional(
      "grid",
      (g) => text(g, "orientation") === "isometric",
      false,
    );
    /** Tiled puts pictures on the lower left corner of the cell, the engine on its centre. */
    const offsetOf = (w: number, h: number): readonly [number, number] => [
      (w - target.grid.width) / 2 + shift[0],
      (target.grid.height - h) / 2 + shift[1],
    ];
    const alignment = r.optional("objectalignment", (a) => ALIGNMENTS[a.string()], undefined);
    const readTile = (
      t: DataReader,
      w: number,
      h: number,
      size?: number,
      indices?: ReadonlyMap<number, number>,
    ): Mutable<TileDef> => {
      const at = `${where} tile ${t.at("id").integer(0)}`;
      this.check(t, at, TILE_FIELDS, TILE_UNSUPPORTED);
      const tile: Mutable<TileDef> = {};
      const weight = number(t, "probability", 1);
      if (weight !== 1) tile.weight = weight;
      const data = this.tileData(t, at, target);
      if (Object.keys(data).length > 0) tile.data = data;
      if (t.has("objectgroup")) {
        const grid = isometricShapes ? r.at("grid") : undefined;
        tile.collision = this.colliders(
          t.at("objectgroup"),
          at,
          [w, h],
          offsetOf(w, h),
          target,
          grid,
        );
      }
      if (t.has("animation")) {
        if (size === undefined) {
          issues.add(at, "an animation of separate images was left out; it needs an atlas");
        } else {
          tile.animation = {
            frames: t
              .at("animation")
              .list()
              .map((f) => {
                const source = f.at("tileid").integer(0);
                const id = indices
                  ? (indices.get(source) ?? f.fail("missing animation frame " + source))
                  : source;
                return {
                  tile: [id % size, Math.floor(id / size)] as const,
                  seconds: f.at("duration").number() / 1000,
                };
              }),
          };
        }
      }
      return tile;
    };

    if (!r.has("image")) {
      const sources = new Map<number, number>();
      const sizes = new Map<number, boolean>();
      const collection = list(r, "tiles");
      const images = new Map(collection.map((t) => [t.at("id").integer(0), t]));
      if (images.size !== collection.length) r.at("tiles").fail("duplicate tile ID");
      for (const [id, t] of images) {
        const w = number(t, "width", number(t, "imagewidth", width));
        const h = number(t, "height", number(t, "imageheight", height));
        const margin = [number(t, "x"), number(t, "y")] as const;
        let texture = this.output.texture(path, t.at("image").string());
        let cols = 1,
          rows = 1;
        let indices: Map<number, number> | undefined;
        if (bake && t.has("animation")) {
          const ids = [
            ...new Set([
              id,
              ...t
                .at("animation")
                .list()
                .map((frame) => frame.at("tileid").integer(0)),
            ]),
          ];
          const frames = ids.map(
            (tile) => images.get(tile) ?? t.fail("missing image tile " + tile),
          );
          const sameSize = frames.every(
            (frame) =>
              number(frame, "width", number(frame, "imagewidth", width)) === w &&
              number(frame, "height", number(frame, "imageheight", height)) === h,
          );
          if (sameSize && ids.length <= MAX_TILE + 1) {
            this.output.conversions.add(
              where + " tile " + id,
              "image animation packed into a native atlas",
            );
            cols = Math.ceil(Math.sqrt(ids.length));
            rows = Math.ceil(ids.length / cols);
            texture = bake({
              images: frames.map((frame) => this.output.texture(path, frame.at("image").string())),
              columns: cols,
              frames: frames.map((frame) => ({
                x: number(frame, "x"),
                y: number(frame, "y"),
                width: w,
                height: h,
              })),
            });
            indices = new Map(ids.map((tile, i) => [tile, i]));
          }
        }
        const tiles = { "0,0": readTile(t, w, h, indices ? cols : undefined, indices) };
        sizes.set(id, w === h);
        sources.set(
          id,
          target.source(`${key}/${id}`, `${name} ${id}`, () => ({
            texture,
            columns: cols,
            rows,
            tileSize: [w, h],
            margin: indices ? [0, 0] : margin,
            tiles: withOffset(tiles, 1, 1, offsetOf(w, h)),
          })),
        );
      }
      if (r.has("wangsets") && list(r, "wangsets").length > 0) {
        issues.add(where, "terrains of a collection of images were left out");
      }
      return {
        name,
        alignment,
        isSquare: (tile) => sizes.get(tile) === true,
        cell: (tile, transform) => {
          const source = sources.get(tile);
          return source && packCell({ source, column: 0, row: 0, transform });
        },
      };
    }

    const tiles: Record<string, Mutable<TileDef>> = {};
    const tileAt = (id: number): Mutable<TileDef> =>
      (tiles[`${id % columns},${Math.floor(id / columns)}`] ??= {});
    for (const t of list(r, "tiles")) {
      Object.assign(tileAt(t.at("id").integer(0)), readTile(t, width, height, columns));
    }
    for (const w of list(r, "wangsets")) this.terrainSet(w, where, target, tileAt);
    const margin = number(r, "margin");
    const spacing = number(r, "spacing");
    const image = this.output.texture(path, r.at("image").string());
    if (colorKey && bake)
      this.output.conversions.add(where, "color key " + colorKey + " decoded to alpha");
    const source = target.source(key, name, () => ({
      texture: colorKey && bake ? bake({ images: [image], colorKey }) : image,
      columns,
      rows: Math.ceil(count / columns),
      tileSize: [width, height],
      margin: [margin, margin],
      spacing: [spacing, spacing],
      tiles: withOffset(tiles, columns, count, offsetOf(width, height)),
    }));
    return {
      name,
      alignment,
      isSquare: () => width === height,
      cell: (tile, transform) =>
        tile < count ? tileCell(source, columns, tile, transform) : undefined,
    };
  }

  private tileData(t: DataReader, at: string, target: TileSetBuilder): Record<string, TileValue> {
    const data: Record<string, TileValue> = {};
    const type = classOf(t);
    const properties = { ...(type !== "" && { class: type }), ...readProperties(t) };
    for (const [name, value] of Object.entries(properties)) {
      if (typeof value !== "number" && typeof value !== "string" && typeof value !== "boolean") {
        this.output.issues.add(
          at,
          `property "${name}" was left out: tiles have no properties of class type`,
        );
      } else if (target.declare(name, value, at)) data[name] = value;
    }
    return data;
  }

  private colliders(
    group: DataReader,
    at: string,
    [w, h]: readonly [number, number],
    [offsetX, offsetY]: readonly [number, number],
    target: TileSetBuilder,
    grid?: DataReader,
  ): TileDef["collision"] {
    const gridWidth = grid?.at("width").integer(1) ?? w;
    const gridHeight = grid?.at("height").integer(1) ?? h;
    const project = (x: number, y: number) =>
      grid ? ([((x - y) * gridWidth) / (2 * gridHeight), (x + y) / 2] as const) : ([x, y] as const);
    const layers: Record<string, { polygon: number[]; oneWay?: boolean }[]> = {};
    for (const o of list(group, "objects")) {
      const kind = ["ellipse", "point", "polyline", "capsule", "gid", "text"].find((k) => o.has(k));
      if (kind !== undefined) {
        this.output.issues.add(at, `a collider was left out: ${kind} objects cannot be one`);
        continue;
      }
      const [ow, oh] = [number(o, "width"), number(o, "height")];
      const points = o.has("polygon") ? readPoints(o.at("polygon")) : [0, 0, ow, 0, ow, oh, 0, oh];
      const angle = (number(o, "rotation") * Math.PI) / 180;
      const [cos, sin] = [detCos(angle), detSin(angle)];
      const [ox, oy] = project(o.at("x").number(), o.at("y").number());
      const x = ox - w / 2 + offsetX + (grid ? Math.floor(gridWidth / 2) : 0);
      const y = oy - h / 2 + offsetY + (grid ? h - gridHeight : 0);
      const polygon: number[] = [];
      for (let i = 0; i < points.length; i += 2) {
        const [px, py] = project(points[i] as number, points[i + 1] as number);
        polygon.push(x + cos * px - sin * py, y + sin * px + cos * py);
      }
      const layer = classOf(o) || SOLID;
      target.collision[layer] = {};
      const oneWay = readProperties(o)["oneWay"] === true;
      (layers[layer] ??= []).push({ polygon, ...(oneWay && { oneWay }) });
    }
    return layers;
  }

  private terrainSet(
    r: DataReader,
    tilesetName: string,
    target: TileSetBuilder,
    tileAt: (id: number) => Mutable<TileDef>,
  ): void {
    const { issues } = this.output;
    let name = r.at("name").string();
    const where = `${tilesetName} terrain set "${name}"`;
    const { grid } = target;
    if (grid.offset !== undefined) {
      issues.add(where, "terrains are converted for orthogonal and isometric maps only");
      return;
    }
    while (target.terrains[name]) name += " 2";
    const type = r.at("type").oneOf(["corner", "edge", "mixed"]);
    const match: TerrainMatch =
      type === "corner" ? "corners" : type === "edge" ? "sides" : "cornersAndSides";
    const names: string[] = [];
    const terrains: Record<string, { color?: string }> = {};
    for (const c of r.at("colors").list()) {
      let terrain = c.at("name").string() || `color ${names.length + 1}`;
      while (terrains[terrain]) terrain += " 2";
      names.push(terrain);
      const color = readColor(c, "color");
      terrains[terrain] = color === undefined ? {} : { color };
      if (number(c, "probability", 1) !== 1) {
        issues.add(where, "probabilities of colors were left out; those of tiles are used");
      }
    }
    target.terrains[name] = { match, terrains };

    const { sideNames, cornerNames } = createGrid(grid);
    for (const t of r.at("wangtiles").list()) {
      const id = t.at("tileid").integer(0);
      const colors = t
        .at("wangid")
        .list()
        .map((v) => v.integer(0, names.length));
      // Eight places clockwise from the top; the engine's sides start on the right, its corners at the lower right.
      const around = (places: readonly string[], first: number): Record<string, string> =>
        Object.fromEntries(
          places.flatMap((place, i) => {
            const color = colors[(first + 2 * i) % 8] ?? 0;
            return color === 0 ? [] : [[place, names[color - 1] as string]];
          }),
        );
      const sides = match === "corners" ? {} : around(sideNames, 2);
      const corners = match === "sides" ? {} : around(cornerNames, 3);
      const used = [...Object.values(sides), ...Object.values(corners)];
      if (used.length === 0) continue;
      const countOf = (terrain: string) => used.filter((u) => u === terrain).length;
      const centre = names.reduce((a, b) => (countOf(b) > countOf(a) ? b : a));
      const tile = tileAt(id);
      if (tile.terrain) {
        issues.add(where, "some tiles are in another terrain set already; they stay only there");
        continue;
      }
      tile.terrain = { set: name, terrain: centre, sides, corners } satisfies TileTerrainDef;
      if (countOf(centre) < used.length) {
        issues.add(
          where,
          "Tiled does not say which terrain the middle of a tile belongs to; tiles with several got the most common one",
        );
      }
    }
  }
}

class MapImporter {
  private readonly name: string;
  private readonly grid: GridDef;
  private readonly target: TileSetBuilder;
  private readonly tilesets: readonly { readonly first: number; readonly tiles: TiledTiles }[];
  private readonly layers: TilemapLayer[] = [];
  /** Names of `layers` in the file, where several can have the same, by their own. */
  private readonly givenNames = new Map<string, string>();
  private readonly objects: ImportedObject[] = [];
  private readonly layerIds: string[] = [];
  private readonly visuals: NonNullable<ImportedMap["visuals"]>[number][] = [];
  private readonly layerData: Record<string, ImportedData> = {};

  constructor(
    private readonly importer: TiledImporter,
    private readonly output: ImportOutput,
    private readonly path: string,
    private readonly r: DataReader,
    private readonly budget: CellBudget,
  ) {
    this.name = baseName(path);
    this.grid = readGrid(r);
    this.target = output.tilesetFor(this.grid);
    this.tilesets = list(r, "tilesets")
      .map((t) => ({
        first: t.at("firstgid").integer(1),
        tiles: importer.tileset(t, path, this.target),
      }))
      .sort((a, b) => b.first - a.first);
  }

  async run(): Promise<void> {
    const { r, grid } = this;
    this.importer.check(r, this.name, MAP_FIELDS, MAP_UNSUPPORTED);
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
    this.output.addMap(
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
      const where = `${this.name} layer "${name}"`;
      const type = l.at("type").oneOf(["tilelayer", "objectgroup", "imagelayer", "group"]);
      this.importer.check(l, where, LAYER_FIELDS, LAYER_UNSUPPORTED);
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
      const layerName = type === "tilelayer" ? freeName(name, this.layers) : name;
      const blend = text(l, "mode") || "normal";
      if (type === "imagelayer" || blend !== "normal" || state.parallax.some((f) => f !== 1)) {
        this.visuals.push({
          layer: layerName,
          layersBelow: this.layers.length,
          parallax: state.parallax,
          origin: [number(this.r, "parallaxoriginx"), number(this.r, "parallaxoriginy")],
          blend,
          offset: [state.x, state.y],
          visible: state.visible,
          tint: state.tint,
          ...(type === "imagelayer" && {
            image: this.output.texture(this.path, l.at("image").string()),
            repeat: [flag(l, "repeatx"), flag(l, "repeaty")] as const,
          }),
        });
      }
      if (type === "tilelayer") this.givenNames.set(layerName, name);
      if (text(l, "class") !== "") data["class"] = l.at("class").string();
      if (Object.keys(data).length > 0) this.layerData[layerName] = data;
      if (type === "imagelayer")
        this.output.issues.add(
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
    for (const block of blocksOf(l)) {
      const [left, top, width] = [
        number(block, "x"),
        number(block, "y"),
        block.at("width").integer(1),
      ];
      this.budget.claim(block.at("width"), tilesIn(block));
      const gids = await readGids(block, l);
      for (let i = 0; i < gids.length; i++) {
        const cell = this.cellOf(gids[i] as number, where);
        if (cell) cells.set(left + (i % width), top + Math.floor(i / width), cell);
      }
    }
    const { x, y, tint, visible } = state;
    const empty = createLayer(name, this.target.path, { offsetX: x, offsetY: y, tint, visible });
    this.layerIds.push(l.has("id") ? "id:" + l.at("id").integer(0) : "name:" + name);
    this.layers.push(cells.into(empty));
  }

  /** 0 for no tile. */
  private cellOf(gid: number, where: string): number {
    const id = gid & GID_MASK;
    if (id === 0) return 0;
    const hexagonal = this.grid.shape === "hexagonal";
    let transform =
      (gid & FLIPPED_X ? FLIP_X : 0) |
      (gid & FLIPPED_Y ? FLIP_Y : 0) |
      (gid & FLIPPED_DIAGONALLY ? TRANSPOSE : 0);
    if (hexagonal && gid & (FLIPPED_DIAGONALLY | ROTATED_120)) {
      transform &= ~TRANSPOSE;
      if ((gid & (FLIPPED_DIAGONALLY | ROTATED_120)) === (FLIPPED_DIAGONALLY | ROTATED_120))
        transform ^= FLIP_X | FLIP_Y;
      else
        this.output.issues.add(
          where,
          "a tile turned by a multiple of 60 degrees is not turned; add a picture for it",
        );
    }
    const entry = this.tilesets.find((t) => t.first <= id);
    const cell = entry?.tiles.cell(id - entry.first, transform);
    if (!entry || cell === undefined) {
      this.output.issues.add(where, `tile ${id} was left out: no tile set has it`);
      return 0;
    }
    if (transform & TRANSPOSE && !entry.tiles.isSquare(id - entry.first)) {
      this.output.issues.add(
        where,
        "a turned tile that is not square sits on the middle of its cell, not its corner",
      );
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
    const template = o.has("template")
      ? resolvePath(this.path, o.at("template").string())
      : undefined;
    if (template) {
      const document = this.importer.open(template);
      document.at("type").oneOf(["template"]);
      const base = document.at("object");
      if (base.has("template")) base.fail("a template cannot inherit another template");
      const properties = new Map(
        [...list(base, "properties"), ...list(o, "properties")].map((p) => [
          p.at("name").string(),
          p.value,
        ]),
      );
      const merged = {
        ...(base.value as Record<string, unknown>),
        ...(o.value as Record<string, unknown>),
        properties: [...properties.values()],
      } as Record<string, unknown>;
      delete merged.template;
      if (base.has("gid") && !o.has("gid")) {
        const ref = document.at("tileset");
        const file = tilesetPath(template, ref.at("source").string());
        const target = list(this.r, "tilesets").find(
          (t) => t.has("source") && tilesetPath(this.path, t.at("source").string()) === file,
        );
        if (!target)
          return ref.fail("template tile set " + file + " must be included in " + this.path);
        const gid = base.at("gid").integer(1);
        merged.gid = gid - ref.at("firstgid").integer(1) + target.at("firstgid").integer(1);
      }
      o = new DataReader(merged, where + " template " + template);
    }
    this.importer.check(o, where, OBJECT_FIELDS, OBJECT_UNSUPPORTED);
    const diamond = this.grid.shape === "isometric" && this.grid.offset === undefined;
    // On isometric maps both axes of objects run along the grid, in units of the tile height.
    const along = this.grid.width / this.grid.height / 2;
    const project = (x: number, y: number) => (diamond ? [(x - y) * along, (x + y) / 2] : [x, y]);
    const projectAll = (points: readonly number[]) =>
      points.flatMap((x, i) => (i % 2 === 0 ? project(x, points[i + 1] as number) : []));

    const gid = number(o, "gid");
    const [width, height] = [number(o, "width"), number(o, "height")];
    let [x, y] = project(o.at("x").number(), o.at("y").number()) as [number, number];
    let points: readonly number[] = [];
    let shape: ImportedObject["shape"] = "rectangle";
    let pivot: readonly [number, number] = [0, 0];
    if (gid !== 0) {
      shape = "tile";
      const tiles = this.tilesets.find((t) => t.first <= (gid & GID_MASK))?.tiles;
      pivot = tiles?.alignment ?? (diamond ? [0.5, 1] : [0, 1]);
    } else if (o.has("polygon") || o.has("polyline")) {
      shape = o.has("polygon") ? "polygon" : "polyline";
      points = projectAll(readPoints(o.at(shape)));
    } else if (flag(o, "point")) shape = "point";
    else if (diamond) {
      shape = "polygon";
      points = projectAll([0, 0, width, 0, width, height, 0, height]);
      if (flag(o, "ellipse"))
        this.output.issues.add(where, "an ellipse on an isometric map became its box");
    } else if (flag(o, "ellipse")) shape = "ellipse";

    const rotation = (number(o, "rotation") * Math.PI) / 180;
    const data = readProperties(o);
    if (o.has("text")) {
      data["text"] = o.at("text").value;
      this.output.issues.add(where, "a text object became a rectangle with the text in its data");
    }
    if (shape === "rectangle" || shape === "ellipse" || shape === "tile") {
      // Tiled turns objects around their position, the engine around their centre.
      const [dx, dy] = [(0.5 - pivot[0]) * width, (0.5 - pivot[1]) * height];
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
      rotation,
      points,
      tile: gid === 0 ? "" : formatCell(this.cellOf(gid, where)),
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
export function importTiled(options: TiledImportOptions): Promise<ImportResult> {
  return new TiledImporter(options).run();
}
