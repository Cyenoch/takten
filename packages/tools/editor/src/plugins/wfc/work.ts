import { explanationText, finish } from "@takten/procgen";
import {
  blockOfSteps,
  compileWfc,
  explainLayerSteps,
  fillLayer,
  type LayerFill,
} from "@takten/procgen/tilemap";
import { createTileSet, EMPTY, type CellPosition } from "@takten/tilemap";

import { isIn, tilesOf } from "./cells";
import type { Answer, Job, Question, Why } from "./job";
import { tilesIn } from "./rulesModel";

/** As many as the text names. */
const MOST_CAUSES = 4;

function fillOf({ rules, tileset, area, cells, region, keep }: Job, seed: number): LayerFill {
  const get = (x: number, y: number) =>
    isIn(area, { x, y }) ? (cells[(y - area.y) * area.width + x - area.x] as number) : EMPTY;
  const compiled = compileWfc(rules, createTileSet(tileset, rules.tileset));
  return { rules: compiled, cells: { get }, area, region, keep, seed };
}

/** Why a cell of a result has its tile, or why there is no result. */
function whyOf(fill: LayerFill, at?: CellPosition): Why & { readonly fixed: CellPosition[] } {
  const found = finish(explainLayerSteps(fill, at));
  const { cell, contradiction } = found;
  const neighbours = cell?.removed.flatMap(({ reason, isTogether }) =>
    "cell" in reason && !isTogether ? [reason.cell] : [],
  );
  const roots = at ? [] : (cell?.roots.filter(({ kind }) => kind !== "alone") ?? []);
  const causes = cell
    ? [
        ...(neighbours ?? []),
        ...roots.slice(0, MOST_CAUSES).map((root) => root.cell),
        ...(at ? [] : cell.together.slice(0, MOST_CAUSES).map((root) => root.cell)),
      ]
    : (contradiction?.cells ?? []);
  return {
    cell: cell?.cell ?? contradiction?.cells[0] ?? null,
    causes: [...new Map(causes.map((cause) => [`${cause.x},${cause.y}`, cause])).values()],
    // With flips and turns, so that the panel can show each tile as it would be.
    lines: explanationText(found, { locale: "en", roots: false }),
    fixed: roots.flatMap((root) => (root.kind === "fixed" ? [root.cell] : [])),
  };
}

/** The cells that are to stay whose tiles the rules don't have. */
function unknownIn({ rules, region, keep, tileset }: Job, { cells }: LayerFill): CellPosition[] {
  const kept = keep.filter((cell) => isIn(region, cell));
  if (kept.length === 0) return [];
  const known = tilesIn(rules, createTileSet(tileset, rules.tileset));
  return kept.filter(({ x, y }) => !known.includes(tilesOf([cells.get(x, y)])[0] as string));
}

function answerTo(job: Job, { kind, seed, cell }: Question): Answer {
  const fill = fillOf(job, seed);
  if (kind === "why") return { kind: "why", why: whyOf(fill, cell) };
  const unknown = unknownIn(job, fill);
  if (kind === "fill") {
    if (unknown.length > 0) return { kind: "failed", isCertain: true, cells: unknown };
    const made = fillLayer(fill);
    if (made.ok) return { kind: "made", changes: made.changes, seams: made.seams };
    return { kind: "failed", isCertain: made.reason === "impossible", cells: made.cells };
  }
  if (unknown.length > 0) {
    const why: Why = { cell: unknown[0] as CellPosition, causes: [], lines: [] };
    return { kind: "block", block: { kind: "unknown", cells: unknown }, why };
  }
  const { fixed, ...why } = whyOf(fill);
  return { kind: "block", block: finish(blockOfSteps(fill, fixed)), why };
}

/** The page ends the worker after the answer, or when nobody waits for one any more. */
onmessage = ({ data }: MessageEvent<{ readonly job: Job; readonly question: Question }>) => {
  let answer: Answer;
  try {
    answer = answerTo(data.job, data.question);
  } catch (error) {
    answer = { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
  postMessage(answer);
};
