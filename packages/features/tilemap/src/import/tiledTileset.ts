import type { DataReader } from "@takten/assets";
import { detCos, detSin } from "@takten/math";
import { MAX_ATLAS_CELLS, packCell } from "../cell";
import { createGrid } from "../grid";
import type { TerrainMatch, TileDef, TileTerrainDef, TileValue } from "../tilesetDef";
import {
  MAX_TILE,
  resolvePath,
  SOLID,
  tileCell,
  withOffset,
  type Mutable,
  type TileSetBuilder,
} from "./builder";
import {
  GID_MASK,
  classOf,
  list,
  number,
  readColor,
  readPoints,
  readProperties,
  text,
  words,
  type TiledSource,
  type Unsupported,
} from "./tiledSource";

/** Tiled can keep XML references in a JSON map or template. */
function tilesetPath(owner: string, source: string) {
  return resolvePath(owner, source).replace(/\.tsx$/i, ".tsj");
}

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

/** The tiles of one Tiled tile set in the document. */
export interface TiledTiles {
  readonly shift: readonly [number, number];
  /** Undefined for a number without a tile. */
  cell(tile: number, transform: number): number | undefined;
  readonly alignment: readonly [number, number] | undefined;
}

/** Atlas identities, tile properties, collision geometry and terrain rules for one import. */
export class TiledTilesets {
  private readonly tilesets = new Map<string, TiledTiles>();

  constructor(private readonly source: TiledSource) {}

  tileset(entry: DataReader, mapPath: string, target: TileSetBuilder): TiledTiles {
    const source = text(entry, "source");
    const path = source === "" ? mapPath : tilesetPath(mapPath, source);
    const key = `${target.path}|${path}|${source === "" ? entry.at("firstgid").integer(1) : ""}`;
    let tiles = this.tilesets.get(key);
    if (!tiles) {
      const r = source === "" ? entry : this.source.open(path, entry.at("source"));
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
    const { issues } = this.source.output;
    const name = r.at("name").string();
    const where = `${path} tile set "${name}"`;
    const bake = this.source.options.bakeAtlas;
    this.source.check(
      r,
      where,
      r.has("image") ? [...TILESET_FIELDS, "transparentcolor"] : TILESET_FIELDS,
      TILESET_UNSUPPORTED,
    );
    const width = r.at("tilewidth").integer(1);
    const height = r.at("tileheight").integer(1);
    const columns = r.optional("columns", (v) => v.integer(0, MAX_ATLAS_CELLS), 0);
    const count = r.at("tilecount").integer(0, MAX_TILE + 1);
    const atlas = r.has("image");
    if (atlas && !columns) r.at("columns").fail("an atlas needs at least one column");
    const entries = new Map<number, DataReader>();
    for (const t of list(r, "tiles")) {
      const id = t.at("id").integer(0, atlas ? count - 1 : GID_MASK);
      if (entries.has(id)) t.at("id").fail("duplicate tile ID " + id);
      entries.set(id, t);
    }
    const definitions = new Map<number, Mutable<TileDef>>();
    const tileAt = (id: number) => {
      if (atlas ? id >= count : !entries.has(id)) return r.fail("missing terrain tile " + id);
      if (!definitions.has(id)) definitions.set(id, {});
      return definitions.get(id)!;
    };
    for (const set of list(r, "wangsets")) this.terrainSet(set, where, target, tileAt);
    const shift: readonly [number, number] = r.optional(
      "tileoffset",
      (o) => [o.at("x").number(), o.at("y").number()],
      [0, 0],
    );
    const collisionGrid = r.optional(
      "grid",
      (g) =>
        g.at("orientation").oneOf(["orthogonal", "isometric"]) === "isometric" ? g : undefined,
      undefined,
    );
    /** Tiled puts pictures on the lower left corner of the cell, the engine on its centre. */
    const offsetOf = (w: number, h: number): readonly [number, number] => [
      (w - target.grid.width) / 2 + shift[0],
      (target.grid.height - h) / 2 + shift[1],
    ];
    const alignment = r.optional(
      "objectalignment",
      (a) => {
        const key = a.oneOf(["unspecified", ...Object.keys(ALIGNMENTS)]);
        return ALIGNMENTS[key];
      },
      undefined,
    );
    const readTile = (
      t: DataReader,
      w: number,
      h: number,
      size?: number,
      indices?: ReadonlyMap<number, number>,
    ): Mutable<TileDef> => {
      const id = t.at("id").integer(0);
      const at = `${where} tile ${id}`;
      this.source.check(t, at, TILE_FIELDS, TILE_UNSUPPORTED);
      const tile = tileAt(id);
      const weight = number(t, "probability", 1);
      if (weight !== 1) tile.weight = weight;
      const data = this.tileData(t, at, target);
      if (Object.keys(data).length > 0) tile.data = data;
      if (t.has("objectgroup")) {
        tile.collision = this.colliders(
          t.at("objectgroup"),
          path,
          at,
          [w, h],
          offsetOf(w, h),
          target,
          collisionGrid,
        );
      }
      if (size !== undefined && t.has("animation")) {
        tile.animation = {
          timing: "inclusiveMilliseconds",
          frames: t
            .at("animation")
            .list()
            .map((f) => {
              const source = f.at("tileid").integer(0, indices ? GID_MASK : count - 1);
              const id = indices
                ? (indices.get(source) ?? f.fail("missing animation frame " + source))
                : source;
              return {
                tile: [id % size, Math.floor(id / size)] as const,
                seconds: f.at("duration").integer(1, 0x7fffffff) / 1000,
              };
            }),
        };
      }
      return tile;
    };

    if (!atlas) {
      const sources = new Map<number, number>();
      const frames = new Map(
        [...entries].map(([id, t]) => {
          const x = t.optional("x", (v) => v.integer(0), 0);
          const y = t.optional("y", (v) => v.integer(0), 0);
          const w = t.optional("width", (v) => v.integer(1), number(t, "imagewidth", width));
          const h = t.optional("height", (v) => v.integer(1), number(t, "imageheight", height));
          if (
            x + w > number(t, "imagewidth", Infinity) ||
            y + h > number(t, "imageheight", Infinity)
          )
            t.fail("tile crop reaches outside the source image");
          const image = this.source.output.sourceImage(
            path,
            t.at("image").string(),
            where + " tile " + id,
          );
          return [id, { image, crop: { x, y, width: w, height: h } }] as const;
        }),
      );
      for (const [id, t] of entries) {
        const {
          image,
          crop: { x, y, width: w, height: h },
        } = frames.get(id)!;
        let texture: string | undefined;
        let cols = 1,
          rows = 1;
        let indices: Map<number, number> | undefined;
        if (t.has("animation")) {
          const ids = new Set([id]);
          for (const frame of t.at("animation").list()) {
            const tile = frame.at("tileid").integer(0);
            if (!frames.has(tile)) frame.at("tileid").fail("missing image tile " + tile);
            ids.add(tile);
          }
          const ordered = [...ids];
          const crops = ordered.map((tile) => frames.get(tile)!.crop);
          const mismatch = crops.findIndex((frame) => frame.width !== w || frame.height !== h);
          const at = where + " tile " + id;
          if (mismatch >= 0) {
            issues.add(
              at,
              `animation omitted because image tile ${ordered[mismatch]} needs scaling. Export all frames at ${w}x${h}.`,
            );
          } else if (!bake) {
            issues.add(
              at,
              "animation of separate images omitted; supply bakeAtlas or export a single atlas",
            );
          } else {
            if (ordered.length > MAX_TILE + 1)
              t.at("animation").fail("too many images for one atlas");
            this.source.output.conversions.add(at, "image animation packed into a native atlas");
            cols = Math.ceil(Math.sqrt(ordered.length));
            rows = Math.ceil(ordered.length / cols);
            texture = bake({
              images: ordered.map((tile) => frames.get(tile)!.image),
              columns: cols,
              frames: crops,
            });
            indices = new Map(ordered.map((tile, i) => [tile, i]));
          }
        }
        const tiles = { "0,0": readTile(t, w, h, indices ? cols : undefined, indices) };
        sources.set(
          id,
          target.source(`${key}/${id}`, `${name} ${id}`, () => ({
            texture: texture ?? this.source.output.texture(image),
            columns: cols,
            rows,
            tileSize: [w, h],
            ...(w !== h && { transposeAnchor: "bottomLeft" }),
            margin: indices ? [0, 0] : [x, y],
            tiles: withOffset(tiles, 1, 1, offsetOf(w, h)),
          })),
        );
      }
      return {
        shift,
        alignment,
        cell: (tile, transform) => {
          const source = sources.get(tile);
          return source && packCell({ source, column: 0, row: 0, transform });
        },
      };
    }

    const tiles: Record<string, Mutable<TileDef>> = {};
    for (const t of entries.values()) readTile(t, width, height, columns);
    for (const [id, tile] of definitions)
      tiles[`${id % columns},${Math.floor(id / columns)}`] = tile;
    const margin = number(r, "margin");
    const spacing = number(r, "spacing");
    const source = target.source(key, name, () => ({
      texture: this.source.image(r, path, where),
      columns,
      rows: Math.ceil(count / columns),
      tileSize: [width, height],
      ...(width !== height && { transposeAnchor: "bottomLeft" }),
      margin: [margin, margin],
      spacing: [spacing, spacing],
      tiles: withOffset(tiles, columns, count, offsetOf(width, height)),
    }));
    return {
      shift,
      alignment,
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
        this.source.output.issues.add(
          at,
          `property "${name}" was left out: tiles have no properties of class type`,
        );
      } else if (target.declare(name, value, at)) data[name] = value;
    }
    return data;
  }

  private colliders(
    group: DataReader,
    path: string,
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
    const layers: Record<string, { polygon: number[]; oneWay?: boolean }[]> = Object.create(null);
    for (const [index, raw] of list(group, "objects").entries()) {
      const where = raw.has("id")
        ? at + " object " + raw.at("id").integer(0)
        : at + " objects[" + index + "]";
      const { object: o } = this.source.object(raw, path, where);
      const kind =
        o.optional("gid", (v) => v.integer(0, 0xffffffff), 0) !== 0
          ? "gid"
          : ["ellipse", "point", "polyline", "capsule", "text"].find(
              (k) => o.has(k) && o.at(k).value !== false,
            );
      if (kind !== undefined) {
        this.source.output.issues.add(
          where,
          kind + " collider omitted. Export a closed polygon or rectangle.",
        );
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
      if (layer === "__proto__") o.fail("choose another collision layer name");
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
    const { issues } = this.source.output;
    let name = r.at("name").string();
    const where = `${tilesetName} terrain set "${name}"`;
    const { grid } = target;
    if (grid.shape === "hexagonal") {
      issues.add(
        where,
        "four-sided Wang rules cannot describe six neighbors; keep the baked cells or author hex terrain rules",
      );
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
      if (colors.length !== 8) t.at("wangid").fail("expected eight edge and corner colors");
      // Wang Right and BottomRight are indices 2 and 3. On both diamond layouts these face down-right and down.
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
        issues.add(
          where + " tile " + id,
          "the tile stays in its first terrain set; split the tile to assign a second set",
        );
        continue;
      }
      tile.terrain = { set: name, terrain: centre, sides, corners } satisfies TileTerrainDef;
      if (countOf(centre) < used.length) {
        issues.add(
          where + " tile " + id,
          "Tiled has no center terrain; the most frequent color was selected: " +
            centre +
            ". Check the center before painting.",
        );
      }
    }
  }
}
