import { DataReader } from "@takten/assets";

import { FLIP_X, FLIP_Y, formatCell, MAX_ALTERNATIVE, MAX_ATLAS_CELLS } from "../cell";
import { createLayer, type TilemapLayer } from "../map";
import { writePattern } from "../edit";
import type { RuleDef, StampDef, TileDef, TileValue } from "../tilesetDef";
import {
  ChunkedCells,
  freeName,
  ImportOutput,
  MAX_TILE,
  readIntegers,
  resolvePath,
  SOLID,
  tileCell,
  visitList,
  withOffset,
  withOpacity,
  type CellBudget,
  type Mutable,
  type TileSetBuilder,
} from "./builder";
import type { ImportedObject, ImportOptions, ImportResult } from "./types";

export interface LdtkImportOptions extends ImportOptions {
  /** Path of the `*.ldtk` project. Image paths are resolved against it, so use the path the game's assets have. */
  readonly project: string;
  /** Text of the project, and of its `*.ldtkl` levels if it saves them separately, by path. */
  readonly files: Readonly<Record<string, string>>;
  /** Path for the tile set document that all levels share, e.g. "caves.tileset.json". */
  readonly tileset: string;
  /** Which IntGrid values are walls, by layer identifier. They get whole-cell colliders. */
  readonly solid?: Readonly<Record<string, readonly number[]>>;
}

type Placed = readonly [x: number, y: number, cell: number];

/** Custom data layers of the invisible tiles that IntGrid values become. */
const VALUE = "intGrid";
const VALUE_NAME = "intGridName";
const MARKER_COLUMNS = 256;

const fields = (r: DataReader): Record<string, unknown> =>
  Object.fromEntries(
    r
      .at("fieldInstances")
      .list()
      .map((f) => [f.at("__identifier").string(), f.at("__value").value]),
  );

const list = (r: DataReader, key: string): readonly DataReader[] =>
  r.optional(key, (v) => v.list(), []);
/** Optional fields are often null in LDtk files. */
const isSet = (r: DataReader, key: string): boolean => r.has(key) && r.at(key).value !== null;

const isEmptyList = (r: DataReader, key: string): boolean => {
  const { value } = r.at(key);
  return value === undefined || (Array.isArray(value) && value.length === 0);
};

/** In the order in which LDtk draws them. */
const TILE_LISTS = ["gridTiles", "autoLayerTiles"] as const;
const visitTiles = (layer: DataReader, visit: (tile: DataReader) => void): void => {
  for (const key of TILE_LISTS) if (layer.has(key)) visitList(layer.at(key), visit);
};
const opacityOf = (tile: DataReader): number =>
  Math.round(255 * tile.optional("a", (a) => a.number(0, 1), 1));

const ANYTHING = 1_000_001;

/** A rule as tile sets have it, or why it cannot be one. */
function convertRule(
  r: DataReader,
  painted: DataReader,
  cellOf: (tile: number) => number,
  columns: number,
  budget: CellBudget,
): RuleDef | string {
  const number = (key: string, fallback: number) => r.optional(key, (v) => v.number(), fallback);
  if (r.optional("perlinActive", (v) => v.boolean(), false)) return "it uses Perlin noise";
  if (number("alpha", 1) < 1) return "its tiles are translucent";
  const moved = ["tileXOffset", "tileYOffset", "tileRandomXMin", "tileRandomXMax"];
  if ([...moved, "tileRandomYMin", "tileRandomYMax"].some((key) => number(key, 0) !== 0)) {
    return "its tiles are not on the grid";
  }
  const entry = (value: number): string | undefined => {
    if (value === 0) return ".";
    const [not, wanted] = [value < 0 ? "!" : "", Math.abs(value)];
    if (wanted === ANYTHING) return `${not}*`;
    if (wanted <= 999) return `${not}${wanted}`;
    const group = Math.floor(wanted / 1000) - 1;
    const values = list(painted, "intGridValues")
      .filter((v) => v.optional("groupUid", (g) => g.integer(), 0) === group)
      .map((v) => v.at("value").integer());
    return values.length > 0 ? not + values.join("|") : undefined;
  };
  const size = r.at("size").integer(1, 7);
  const entries = r
    .at("pattern")
    .list()
    .map((v) => entry(v.integer()));
  if (entries.includes(undefined)) return "it looks for a group without values";
  const [pivotX, pivotY] = [number("pivotX", 0), number("pivotY", 0)];
  const isStamp = r.at("tileMode").string() === "Stamp";
  const tiles: (string | StampDef)[] = [];
  for (const choice of r.at("tileRectsIds").list()) {
    const ids = choice.list().map((v) => v.integer(0, MAX_TILE));
    const xs = ids.map((id) => id % columns);
    const ys = ids.map((id) => Math.floor(id / columns));
    const [left, top] = [Math.min(...xs), Math.min(...ys)];
    const [width, height] = [Math.max(...xs) - left + 1, Math.max(...ys) - top + 1];
    if (!isStamp && ids.length > 1) return "it puts several tiles into one cell";
    if (ids.length === 1) {
      tiles.push(formatCell(cellOf(ids[0] as number)));
      continue;
    }
    const at = [-pivotX * (width - 1), -pivotY * (height - 1)] as const;
    if (!at.every(Number.isInteger)) return "its tiles are not on the grid";
    budget.claim(choice, width * height);
    const cells = new Uint32Array(width * height);
    for (const [i, id] of ids.entries()) {
      cells[((ys[i] as number) - top) * width + (xs[i] as number) - left] = cellOf(id);
    }
    const stamp = writePattern({ width, height, cells });
    tiles.push({ ...stamp, at: [at[0] + 0, at[1] + 0] });
  }
  const checker = r.at("checker").oneOf(["None", "Horizontal", "Vertical"]);
  return {
    pattern: Array.from({ length: size }, (_, y) =>
      entries.slice(y * size, (y + 1) * size).join(" "),
    ),
    tiles,
    chance: number("chance", 1),
    breakOnMatch: r.at("breakOnMatch").boolean(),
    flipX: r.at("flipX").boolean(),
    flipY: r.at("flipY").boolean(),
    modulo: [number("xModulo", 1), number("yModulo", 1)],
    offset: [number("xOffset", 0), number("yOffset", 0)],
    ...(checker === "Horizontal" && { checker: "horizontal" }),
    ...(checker === "Vertical" && { checker: "vertical" }),
    ...(isSet(r, "outOfBoundsValue") && { outside: r.at("outOfBoundsValue").number() }),
  };
}

class LdtkImporter {
  private readonly output: ImportOutput;
  private readonly project: DataReader;
  private readonly tilesets = new Map<number, DataReader>();
  private readonly layerDefs = new Map<number, DataReader>();
  private readonly levels: readonly DataReader[];
  /** Opacities below 1 (0 to 254) that tiles are placed with, by tile set and tile. They become alternatives. */
  private readonly opacities = new Map<string, number[]>();

  constructor(private readonly options: LdtkImportOptions) {
    this.output = new ImportOutput(options, "ldtk");
    this.project = this.open(options.project);
    const defs = this.project.at("defs");
    for (const t of defs.at("tilesets").list()) this.tilesets.set(t.at("uid").integer(), t);
    for (const l of defs.at("layers").list()) this.layerDefs.set(l.at("uid").integer(), l);
    for (const name of Object.keys(options.solid ?? {})) {
      const known = [...this.layerDefs.values()].map((l) => l.at("identifier").string());
      if (!known.includes(name)) {
        throw new Error(
          `[tilemap] \`solid\` names the layer "${name}"; there are ${known.join(", ")}`,
        );
      }
    }
    this.levels = [this.project, ...list(this.project, "worlds")]
      .flatMap((world) => list(world, "levels"))
      .map((level) =>
        isSet(level, "externalRelPath")
          ? this.open(resolvePath(options.project, level.at("externalRelPath").string()))
          : level,
      );
    for (const layer of this.levels.flatMap((level) => level.at("layerInstances").list())) {
      visitTiles(layer, (t) => {
        const opacity = opacityOf(t);
        if (opacity === 255) return;
        const key = `${layer.at("__tilesetDefUid").integer()}/${t.at("t").integer(0)}`;
        const known = this.opacities.get(key);
        if (!known) this.opacities.set(key, [opacity]);
        else if (!known.includes(opacity)) known.push(opacity);
      });
    }
  }

  run(): ImportResult {
    for (const level of this.levels) this.level(level);
    for (const def of this.layerDefs.values()) {
      const where = `layer "${def.at("identifier").string()}"`;
      const { issues } = this.output;
      if (list(def, "autoRuleGroups").length > 0) this.rules(def, where);
      if (["X", "Y"].some((a) => def.optional(`parallaxFactor${a}`, (v) => v.number(), 0) !== 0)) {
        issues.add(
          where,
          "parallax was left out; add the Parallax component to the layer's entity",
        );
      }
      if (["X", "Y"].some((a) => def.optional(`tilePivot${a}`, (v) => v.number(), 0) !== 0)) {
        issues.add(
          where,
          "the tile pivot was left out; tiles start at the top left corner of their cell",
        );
      }
    }
    return this.output.done();
  }

  /** The rules of an auto layer, under the layer's name. Those that have no equivalent become issues. */
  private rules(layer: DataReader, where: string): void {
    const { issues } = this.output;
    const uid = isSet(layer, "tilesetDefUid") ? layer.at("tilesetDefUid").integer() : undefined;
    const atlas = uid === undefined ? undefined : this.tilesets.get(uid);
    if (uid === undefined || !atlas) {
      issues.add(where, "its rules were left out: it has no tile set");
      return;
    }
    const painted = isSet(layer, "autoSourceLayerDefUid")
      ? (this.layerDefs.get(layer.at("autoSourceLayerDefUid").integer()) as DataReader)
      : layer;
    if (isSet(layer, "autoTilesKilledByOtherLayerUid")) {
      issues.add(where, "its rules also fill the cells where another layer suppresses them");
    }
    const size = layer.at("gridSize").integer(1);
    const target = this.output.tilesetFor({ shape: "square", width: size, height: size });
    const source = this.atlas(uid, atlas, target);
    const columns = atlas.at("__cWid").integer(1, MAX_ATLAS_CELLS);
    const rules: RuleDef[] = [];
    const budget = this.output.budget();
    for (const group of list(layer, "autoRuleGroups")) {
      if (!group.at("active").boolean()) continue;
      const name = `${where} rule group "${group.at("name").string()}"`;
      if (group.optional("isOptional", (v) => v.boolean(), false)) {
        issues.add(name, "was left out: levels switch it on one by one");
        continue;
      }
      if (list(group, "requiredBiomeValues").length > 0) {
        issues.add(name, "was left out: it depends on a field of the level");
        continue;
      }
      for (const r of group.at("rules").list()) {
        if (!r.at("active").boolean() || list(r, "tileRectsIds").length === 0) continue;
        const cellOf = (tile: number) => tileCell(source, columns, tile);
        const rule = convertRule(r, painted, cellOf, columns, budget);
        if (typeof rule !== "string") rules.push(rule);
        else issues.add(`${name} rule ${r.at("uid").integer()}`, `was left out: ${rule}`);
      }
    }
    if (rules.length > 0) {
      target.rules[layer.at("identifier").string()] = { value: VALUE, rules };
    }
  }

  private open(path: string): DataReader {
    const file = this.options.files[path];
    if (file === undefined)
      throw new Error(`[tilemap] the import needs "${path}"; add it to \`files\``);
    return new DataReader(JSON.parse(file), `"${path}"`);
  }

  private level(r: DataReader): void {
    const name = r.at("identifier").string();
    const { output } = this;
    if (isSet(r, "bgRelPath")) {
      output.issues.add(
        `level "${name}"`,
        "background placement is recorded in the object file; use a Sprite or TilingSprite to display it",
      );
    }
    const backgroundImage = isSet(r, "bgRelPath")
      ? output.texture(
          output.sourceImage(this.options.project, r.at("bgRelPath").string(), `level "${name}"`),
        )
      : undefined;
    const layers: TilemapLayer[] = [];
    const layerIds: string[] = [];
    const objects: ImportedObject[] = [];
    // The first one is in front.
    const budget = output.budget();
    for (const l of r.at("layerInstances").list().reverse()) {
      budget.claimLayer(l);
      const start = layers.length;
      this.layer(l, name, layers, objects, budget);
      const iid = l.optional("iid", (v) => v.string(), l.at("__identifier").string());
      const grid = l.at("intGridCsv").value;
      const markers = Array.isArray(grid) && grid.some((v) => v !== 0);
      for (let i = start; i < layers.length; i++) {
        const role = markers && i === start ? "values" : "tiles:" + (i - start - Number(markers));
        layerIds.push(iid + "/" + role);
      }
    }
    output.addMap(
      {
        name,
        path:
          layers.length > 0 ? resolvePath(this.options.project, `${name}.tilemap.json`) : undefined,
        x: r.at("worldX").number(),
        y: r.at("worldY").number(),
        width: r.at("pxWid").number(),
        height: r.at("pxHei").number(),
        ...(r.has("iid") && { region: r.at("iid").string() }),
        ...(backgroundImage && { backgroundImage, backgroundPlacement: r.at("__bgPos").value }),
        depth: r.optional("worldDepth", (v) => v.number(), 0),
        background: isSet(r, "__bgColor") ? r.at("__bgColor").string().toLowerCase() : undefined,
        data: fields(r),
        layerData: {},
        objects,
      },
      layers,
      this.options.project,
      layerIds,
    );
  }

  private layer(
    r: DataReader,
    levelName: string,
    layers: TilemapLayer[],
    objects: ImportedObject[],
    budget: CellBudget,
  ): void {
    const name = r.at("__identifier").string();
    const where = `level "${levelName}" layer "${name}"`;
    const size = r.at("__gridSize").integer(1);
    const [offsetX, offsetY] = [
      r.at("__pxTotalOffsetX").number(),
      r.at("__pxTotalOffsetY").number(),
    ];
    const visible = r.at("visible").boolean();
    const tint = withOpacity(r.at("__opacity").number(0, 1));
    const kind = r.at("__type").oneOf(["IntGrid", "Entities", "Tiles", "AutoLayer"]);
    if (kind === "AutoLayer" && !isSet(r, "autoLayerTiles"))
      r.at("autoLayerTiles").fail(
        where + ": missing stored rule output; export the level with generated tiles",
      );
    if (kind === "Entities") {
      for (const e of r.at("entityInstances").list()) {
        objects.push(this.entity(e, name, layers.length, offsetX, offsetY, visible, tint));
      }
      return;
    }
    const target = this.output.tilesetFor({ shape: "square", width: size, height: size });
    const [columns, rows] = [r.at("__cWid").integer(1), r.at("__cHei").integer(1)];
    budget.claim(r.at("__cWid"), columns * rows);
    const add = (layerName: string, cells: ChunkedCells) => {
      const props = { offsetX, offsetY, tint, visible };
      layers.push(cells.into(createLayer(freeName(layerName, layers), target.path, props)));
    };

    // Layers of other types have an empty list.
    const values = isEmptyList(r, "intGridCsv")
      ? undefined
      : readIntegers(r.at("intGridCsv"), columns * rows, MAX_TILE);
    const highest = values?.reduce((a, b) => Math.max(a, b)) ?? 0;
    if (values && highest > 0) {
      const def = this.layerDefs.get(r.at("layerDefUid").integer());
      const source = this.markers(name, def, target, highest);
      const cells = new ChunkedCells(budget, r);
      for (let i = 0; i < values.length; i++) {
        const value = values[i] as number;
        if (value === 0) continue;
        cells.set(i % columns, Math.floor(i / columns), tileCell(source, MARKER_COLUMNS, value));
      }
      add(name, cells);
    }
    if (TILE_LISTS.every((key) => isEmptyList(r, key))) return;
    const uid = r.at("__tilesetDefUid").integer();
    const atlas = this.tilesets.get(uid);
    if (!atlas) return r.at("__tilesetDefUid").fail(`there is no tile set ${uid}`);
    const atlasColumns = atlas.at("__cWid").integer(1, MAX_ATLAS_CELLS);
    const source = this.atlas(uid, atlas, target);
    // LDtk puts any number of tiles into a cell, the engine one per layer: each goes above those drawn before it there.
    const stack: { readonly cells: ChunkedCells; readonly loose: Placed[] }[] = [];
    const heights = new ChunkedCells(this.output.budget(), r);
    const tileSize = atlas.at("tileGridSize").integer(1);
    visitTiles(r, (t) => {
      const [x, y] = t
        .at("px")
        .list()
        .map((v) => v.number() / size) as [number, number];
      const flips = t.at("f").integer(0, 3);
      const transform = (flips & 1 ? FLIP_X : 0) | (flips & 2 ? FLIP_Y : 0);
      const tile = t.at("t").integer(0);
      const alternative = (this.opacities.get(`${uid}/${tile}`)?.indexOf(opacityOf(t)) ?? -1) + 1;
      if (alternative > MAX_ALTERNATIVE) {
        t.fail(`the tile is used with more than ${MAX_ALTERNATIVE} different opacities`);
      }
      const cell = tileCell(source, atlasColumns, tile, transform, alternative);
      const [left, top, right, bottom] = [Math.floor(x), Math.floor(y), Math.ceil(x), Math.ceil(y)];
      const height = Math.max(
        heights.get(left, top),
        heights.get(right, top),
        heights.get(left, bottom),
        heights.get(right, bottom),
      );
      for (let cy = top; cy <= bottom; cy++) {
        for (let cx = left; cx <= right; cx++) heights.set(cx, cy, height + 1);
      }
      let level = stack[height];
      if (!level) {
        budget.claimLayer(r);
        level = { cells: new ChunkedCells(budget, r), loose: [] };
        stack.push(level);
      }
      if (left === right && top === bottom) level.cells.set(x, y, cell);
      else level.loose.push([x, y, cell]);
    });
    let count = 0;
    for (const { cells, loose } of stack) {
      if (!cells.isEmpty) add(values ? `${name} tiles` : name, cells);
      for (const [x, y, cell] of loose) {
        this.output.issues.add(where, "a tile that is not on the grid became an object");
        objects.push({
          layer: name,
          layersBelow: layers.length,
          id: `${r.at("iid").string()}/${count++}`,
          name: "",
          type: "",
          shape: "tile",
          x: x * size + tileSize / 2 + offsetX,
          y: y * size + tileSize / 2 + offsetY,
          width: tileSize,
          height: tileSize,
          rotation: 0,
          points: [],
          tile: formatCell(cell),
          visible,
          tint,
          data: {},
        });
      }
    }
  }

  /** An atlas without an image: tile `n` stands for the value `n`. */
  private markers(
    layer: string,
    def: DataReader | undefined,
    target: TileSetBuilder,
    highest: number,
  ): number {
    const solid = this.options.solid?.[layer] ?? [];
    const names = new Map(
      (def ? list(def, "intGridValues") : []).map((v) => [
        v.at("value").integer(1, MAX_TILE),
        isSet(v, "identifier") ? v.at("identifier").string() : "",
      ]),
    );
    const last = Math.max(highest, ...names.keys(), ...solid);
    return target.markerSource(`values/${layer}`, `${layer} values`, () => {
      target.declare(VALUE, 0, layer);
      target.declare(VALUE_NAME, "", layer);
      if (solid.length > 0) target.collision[SOLID] = {};
      const tiles: Record<string, TileDef> = {};
      for (let value = 1; value <= last; value++) {
        tiles[`${value % MARKER_COLUMNS},${Math.floor(value / MARKER_COLUMNS)}`] = {
          data: { [VALUE]: value, [VALUE_NAME]: names.get(value) ?? "" },
          ...(solid.includes(value) && { collision: { [SOLID]: true } }),
        };
      }
      const rows = Math.floor(last / MARKER_COLUMNS) + 1;
      return {
        texture: target.textureBefore(`${layer} values`),
        columns: MARKER_COLUMNS,
        rows,
        tiles,
      };
    });
  }

  private atlas(uid: number, r: DataReader, target: TileSetBuilder): number {
    const name = r.at("identifier").string();
    const where = `tile set "${name}"`;
    const sourceId = target.source(`atlas/${uid}`, name, () => {
      const columns = r.at("__cWid").integer(1, MAX_ATLAS_CELLS);
      const rows = r.at("__cHei").integer(1, MAX_ATLAS_CELLS);
      const size = r.at("tileGridSize").integer(1);
      const [padding, spacing] = [r.at("padding").integer(0), r.at("spacing").integer(0)];
      const tiles: Record<string, Mutable<TileDef>> = {};
      const setData = (id: number, key: string, value: TileValue) => {
        if (!target.declare(key, value, where)) return;
        const tile = (tiles[`${id % columns},${Math.floor(id / columns)}`] ??= {});
        tile.data = { ...tile.data, [key]: value };
      };
      for (const tag of list(r, "enumTags")) {
        const value = tag.at("enumValueId").string();
        for (const id of tag.at("tileIds").list()) setData(id.integer(0), value, true);
      }
      for (const d of list(r, "customData")) {
        setData(d.at("tileId").integer(0), "customData", d.at("data").string());
      }
      // Cell alternatives are persistent identities used by maps and local overrides.
      const before = target.previousSource(name);
      for (const [at, old] of Object.entries(before?.tiles ?? {})) {
        if (!old.alternatives) continue;
        const [x, y] = at.split(",").map(Number) as [number, number];
        if (x >= columns || y >= rows) continue;
        const key = uid + "/" + (x + y * columns);
        const palette = Object.entries(old.alternatives).map(([index, alt], i) => {
          if (Number(index) !== i + 1 || !alt.tint || !/^#ffffff[0-9a-f]{2}$/i.test(alt.tint))
            r.fail(where + " tile " + at + ": invalid imported opacity alternative " + index);
          return Number.parseInt(alt.tint!.slice(-2), 16);
        });
        const additions = (this.opacities.get(key) ?? []).filter(
          (value) => !palette.includes(value),
        );
        this.opacities.set(key, [...palette, ...additions]);
      }
      for (const [key, opacities] of this.opacities) {
        const [set, id] = key.split("/").map(Number) as [number, number];
        if (set !== uid) continue;
        if (opacities.length > MAX_ALTERNATIVE)
          r.fail(where + ": too many distinct opacity alternatives across imports");
        (tiles[`${id % columns},${Math.floor(id / columns)}`] ??= {}).alternatives =
          Object.fromEntries(
            opacities.map((opacity, i) => [
              i + 1,
              { tint: `#ffffff${opacity.toString(16).padStart(2, "0")}` },
            ]),
          );
      }
      const texture = isSet(r, "relPath")
        ? this.output.texture(
            this.output.sourceImage(this.options.project, r.at("relPath").string(), where),
          )
        : target.textureBefore(name);
      if (texture === "") {
        this.output.issues.add(
          where,
          "its image is built into LDtk, so the tiles are invisible; set a texture",
        );
      } else if (!isSet(r, "relPath") && /\.(aseprite|ase)$/i.test(texture)) {
        this.output.issues.add(
          where,
          `its image is an Aseprite file, which the engine cannot load; export "${texture}" as PNG and change the texture`,
        );
      }
      const middle = (size - target.grid.width) / 2;
      return {
        texture,
        columns,
        rows,
        tileSize: [size, size],
        margin: [padding, padding],
        spacing: [spacing, spacing],
        tiles: withOffset(tiles, columns, columns * rows, [middle, middle]),
      };
    });
    if (!isSet(r, "relPath")) target.localTexture(sourceId);
    return sourceId;
  }

  private entity(
    r: DataReader,
    layer: string,
    layersBelow: number,
    offsetX: number,
    offsetY: number,
    visible: boolean,
    tint: number,
  ): ImportedObject {
    const type = r.at("__identifier").string();
    const pair = (key: string) =>
      r
        .at(key)
        .list()
        .map((v) => v.number()) as [number, number];
    const [x, y] = pair("px");
    const [pivotX, pivotY] = pair("__pivot");
    const [width, height] = [r.at("width").number(), r.at("height").number()];
    if (isSet(r, "__tile")) {
      this.output.issues.add(
        `entity "${type}"`,
        "entity art is recorded in the object file; bind a prefab to display it",
      );
    }
    return {
      layer,
      layersBelow,
      id: r.at("iid").string(),
      ...(isSet(r, "__tile") && { art: r.at("__tile").value }),
      pivot: [pivotX, pivotY],
      name: "",
      type,
      shape: "rectangle",
      x: x + (0.5 - pivotX) * width + offsetX,
      y: y + (0.5 - pivotY) * height + offsetY,
      width,
      height,
      rotation: 0,
      points: [],
      tile: "",
      visible,
      tint,
      data: fields(r),
    };
  }
}

/**
 * Converts an LDtk project. Every level becomes a `*.tilemap.json` next to the project, and all of them share one tile
 * set document per grid size. Broken files throw; what has no equivalent is listed in `issues`.
 *
 * IntGrid layers become invisible tiles, whose value and name are the custom data "intGrid" and "intGridName". The rules
 * of auto layers go into the tile set under the name of their layer, for `applyRules`.
 */
export const importLdtk = (options: LdtkImportOptions): ImportResult =>
  new LdtkImporter(options).run();
