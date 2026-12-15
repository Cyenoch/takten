import { CommandError, defineCommand, type DataSet } from "@takten/commands";
import type { Vec2 } from "@takten/math";
import { createTileSet, type TileSetDef } from "@takten/tilemap";
import { paintTiles } from "@takten/tilemap/authoring";
import { boxOf, generatedMapOf, paintCommand, tilemapOf, unionBox } from "@takten/tilemap/editing";
import { Effect, Schema } from "effect";

import type { Steps } from "./steps";
import { compileWfc, type WfcDef, type WfcRules } from "./wfcDef";
import { explanationText } from "./wfcExplain";
import {
  blockOfSteps,
  explainLayerSteps,
  fillLayerSteps,
  type LayerBlock,
  type LayerFill,
  type LayerSeam,
} from "./wfcLayer";

// A session waits for a command, so it must not take long. The work is counted in pauses of the solver and not in time,
// because a command must give the same on every machine: 4000 take about half a second on an M5 Pro.
const MAX_CELLS = 64 * 64;
const MAX_AREA = 1024 * 1024;
const MAX_PIECES = 4000;

const cell = Schema.Struct({ x: Schema.Int, y: Schema.Int });
const size = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const box = Schema.Struct({ x: Schema.Int, y: Schema.Int, width: size, height: size });
const where = {
  file: Schema.String.annotate({ description: "Tile map, e.g. assets/maps/cave.tilemap.json" }),
  layer: Schema.String.annotate({ description: "Name of the layer" }),
  rules: Schema.String.annotate({
    description: "Rules to fill it with, e.g. assets/maps/cave.wfc.json",
  }),
  region: box.annotate({
    description: `Cells to make, at most ${MAX_CELLS}. Those around it stay, and it fits them`,
  }),
  area: Schema.optionalKey(
    box.annotate({
      description:
        "The whole map, which the edges and constraints of the rules are about. Default: the box around all tiles of the layer and the region",
    }),
  ),
  seed: Schema.Int.annotate({ default: 0, description: "Another one gives another result" }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(0)),
  ),
  keep: Schema.Array(cell)
    .annotate({ default: [], description: "Cells of the region that stay as they are" })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
};

export const wfcFillInput = Schema.Struct(where);
export type WfcFillInput = (typeof wfcFillInput)["Encoded"];

export const wfcExplainInput = Schema.Struct({
  ...where,
  cell: Schema.optionalKey(
    cell.annotate({
      description:
        "Default: where the region could not be filled, or which of its tiles do not fit those around it",
    }),
  ),
});

/** Reads what the input names. Everything that is wrong with it is an error in words. */
function fillOf(data: DataSet, assetsDir: string, input: (typeof wfcFillInput)["Type"]): LayerFill {
  const { file, layer: name, rules: rulesFile, region, seed, keep } = input;
  const read = (path: string) => {
    const root = data.get(path);
    if (!root) throw new Error(`there is no file ${path}`);
    return root;
  };
  const map = read(file);
  if (generatedMapOf(map, file)) throw new Error(`the cells of ${file} come from a generator`);
  const { layers } = tilemapOf(map, file);
  const layer = layers.find((l) => l.name === name);
  if (!layer) {
    const known = layers.map((l) => l.name).join(", ");
    throw new Error(`${file} has no layer "${name}"; it has ${known}`);
  }
  // Files of the session are checked when they are read.
  const def = read(rulesFile) as unknown as WfcDef;
  if (def.tileset !== layer.tileset) {
    throw new Error(`${rulesFile} is for ${def.tileset}, and the layer uses ${layer.tileset}`);
  }
  if (region.width * region.height > MAX_CELLS) {
    const cells = `${region.width}x${region.height}`;
    throw new Error(`a region of ${cells} has more than ${MAX_CELLS} cells; make it in parts`);
  }
  const area = input.area ?? unionBox(boxOf(layer.chunks), region) ?? region;
  const right = area.x + area.width - region.x - region.width;
  const below = area.y + area.height - region.y - region.height;
  if (region.x < area.x || region.y < area.y || right < 0 || below < 0) {
    throw new Error("the region is not within the area");
  }
  if (area.width * area.height > MAX_AREA) {
    throw new Error(
      `an area of ${area.width}x${area.height} has more than ${MAX_AREA} cells; give a smaller one`,
    );
  }
  return { rules: rulesOf(data, assetsDir, def), cells: layer, area, region, seed, keep };
}

function rulesOf(data: DataSet, assetsDir: string, def: WfcDef): WfcRules {
  if (def.model !== "terrains") return compileWfc(def);
  const file = assetsDir === "" ? def.tileset : `${assetsDir}/${def.tileset}`;
  const tileset = data.get(file) as unknown as TileSetDef | undefined;
  if (!tileset) throw new Error(`there is no tile set ${file}`);
  // Without the masks, whose names only the project knows.
  return compileWfc(
    def,
    createTileSet({ ...tileset, collision: {}, occlusion: {}, areas: {} }, file),
  );
}

/** Undefined when it takes more than `pieces`. */
function finishWithin<T>(steps: Steps<T>, pieces: number): { readonly value: T } | undefined {
  for (let piece = 0; piece < pieces; piece++) {
    const next = steps.next();
    if (next.done) return { value: next.value };
  }
  return undefined;
}

/** In every piece, a constraint looks at the whole map. */
const piecesFor = ({ rules, area }: LayerFill): number =>
  rules.options.constraints.length === 0
    ? MAX_PIECES
    : Math.ceil(MAX_PIECES / Math.max(1, (area.width * area.height) / MAX_CELLS));

const tooMuch = ({ rules, area, region }: LayerFill): string =>
  `gave up on ${region.width}x${region.height} cells, because a command must not take long; use a smaller region` +
  (rules.options.constraints.length === 0
    ? ""
    : `, a smaller area than ${area.width}x${area.height}, or fewer constraints`);

function explain(fill: LayerFill, at?: Readonly<Vec2>): string {
  // Solves the same again and then looks for the causes.
  const found = finishWithin(explainLayerSteps(fill, at), 2 * piecesFor(fill));
  if (!found) return tooMuch(fill);
  const { value } = found;
  const lines = explanationText(value, { locale: "en", nameOf: fill.rules.nameOf });
  if (value.outcome !== "ok") {
    const roots = value.cell?.roots.filter(({ kind }) => kind === "fixed").map(({ cell }) => cell);
    const block = finishWithin(blockOfSteps(fill, roots), 2 * piecesFor(fill));
    if (block) lines.push(wayOut(block.value));
  } else if (!at) {
    const made = finishWithin(fillLayerSteps(fill), piecesFor(fill));
    if (made?.value.ok) lines.push(...seamLines(made.value.seams));
  }
  return lines.join("\n");
}

function seamLines(seams: readonly LayerSeam[]): string[] {
  if (seams.length === 0) return ["It fits everything around the region."];
  return seams.map(({ cell: { x, y }, side, isUnknown }) => {
    const why = isUnknown
      ? "the rules don't have that tile"
      : "the rules don't have these two together";
    return `(${x}, ${y}) does not fit the tile ${SIDE_TEXT[side]}: ${why}.`;
  });
}

const SIDE_TEXT: Readonly<Record<LayerSeam["side"], string>> = {
  right: "on the right",
  below: "below",
  left: "on the left",
  above: "above",
};

function wayOut(block: LayerBlock): string {
  if (block.kind === "keep") {
    const cells = block.cells.map(({ x, y }) => `(${x}, ${y})`);
    return `It works without keeping ${cells.join(block.takesAll ? " and " : " or ")}.`;
  }
  if (block.kind === "constraints") {
    const names = block.names.map((name) => `"${name}"`).join(block.takesAll ? " and " : " or ");
    return `It works without the constraint ${names}.`;
  }
  if (block.kind === "edges") return "It works without `edges` and `onlyAtEdges` in the rules.";
  return "The rules have too little that fits together here: add samples, or make another region.";
}

/**
 * Fills a part of a layer by the rules of a `*.wfc.json` file. It reads maps, tile sets and rules, so the project lists
 * it in `commands` of `src/authoring.ts` itself.
 */
export const generateTiles = defineCommand(
  "wfc.generate",
  "Fills a part of a tile map layer by the rules of a *.wfc.json file, so that it fits the tiles around it as far as the rules allow. If nothing can be made, the error says where and why, and what to change.",
  wfcFillInput,
  (draft, input) => {
    const fail = (message: string): never => {
      throw new CommandError({ code: "INVALID_INPUT", message: `wfc.generate: ${message}` });
    };
    const inWords = <T>(work: () => T): T => {
      try {
        return work();
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    };
    const fill = inWords(() => fillOf(draft.data, draft.assetsDir, input));
    const found = inWords(() => finishWithin(fillLayerSteps(fill), piecesFor(fill)));
    if (!found) return fail(tooMuch(fill));
    const { value } = found;
    if (!value.ok) return fail(explain(fill));
    const paint = paintCommand(input.file, input.layer, value.changes);
    if (paint) paintTiles.apply(draft, paint.input);
  },
  { kinds: [".tilemap.json", ".tileset.json", ".wfc.json"] },
);

/**
 * For tools that only read: why a cell has its tile and not another one, why a region cannot be filled, or which of its tiles
 * do not fit those around it.
 */
export function explainTiles(
  data: DataSet,
  assetsDir: string,
  input: (typeof wfcExplainInput)["Encoded"],
): string {
  const { cell: at, ...rest } = Schema.decodeUnknownSync(wfcExplainInput)(input, {
    onExcessProperty: "error",
  });
  return explain(fillOf(data, assetsDir, rest), at);
}
