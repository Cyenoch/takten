import type { DataRoot } from "@takten/commands";
import type { Rect } from "@takten/math";
import type { WfcDef } from "@takten/procgen/tilemap";
import { cellsIn, EMPTY, type CellPosition } from "@takten/tilemap";
import { boxOf, unionBox } from "@takten/tilemap/editing";

import { t, UserError, type EditorService } from "../../client/api";
import { selectedTarget, type LayerTarget } from "../tilemap/model";
import type { Job } from "./job";
import { tilesOfConstraint, type Constraint } from "./rulesModel";

export const TOOL = "wfc";
export const PANEL = "wfc";
export const RULES_SUFFIX = ".wfc.json";

export const titleOf = (path: string): string => path.replace(/\.wfc\.json$/, "");

/** Rules for the tile set of a layer, by the path that code uses. */
export function rulesFor(editor: EditorService, { layer }: LayerTarget): readonly string[] {
  return [...editor.connection.state.data]
    .filter(
      ([file, data]) =>
        file.endsWith(RULES_SUFFIX) && (data as unknown as WfcDef).tileset === layer.tileset,
    )
    .flatMap(([file]) => editor.assetPathOf(file) ?? []);
}

/** The whole map: all tiles of the layer. */
export const mapBox = ({ layer }: LayerTarget): Rect | null => boxOf(layer.chunks) ?? null;

/** The layer of this scene, so that what is chosen for it is not there on one of another scene with the same name. */
export const keyOf = (editor: EditorService, { entity, path, index }: LayerTarget): string =>
  JSON.stringify([editor.ui.state.file, entity, path, index]);

/** The layer that can be generated on; null for one whose cells are not squares. */
export function squareTarget(editor: EditorService): LayerTarget | null {
  const target = selectedTarget(editor);
  return target?.tileset.grid.def.shape === "square" ? target : null;
}

/** What `Sentence` needs to show texts about a map. */
export const wordsOf = ({ rules, target }: Basis) => ({
  rules: rules as unknown as WfcDef,
  tileset: target.tileset,
});

/** Everything that the results were made from. They are worth nothing once one of these is another object. */
export interface Basis {
  readonly target: LayerTarget;
  readonly rules: DataRoot;
  readonly path: string;
}

export function basisOf(editor: EditorService, target: LayerTarget, path: string): Basis | null {
  const rules = editor.connection.state.data.get(editor.assetFileOf(path));
  return rules ? { target, rules, path } : null;
}

export const isSame = (a: Basis, b: Basis | null): boolean =>
  b !== null &&
  a.rules === b.rules &&
  a.target.entity === b.target.entity &&
  a.target.layer === b.target.layer &&
  a.target.tileset === b.target.tileset;

/** Most cells that are sent to a worker, as `wfc.generate` has it. */
const MAX_AREA = 1024 * 1024;
/** How far the largest squares of rules reach. */
const REACH = 4;

/** The cells that matter: those around the region, or the whole map if the rules say something about it. */
function areaOf(
  { layer }: LayerTarget,
  { constraints = [], edges, onlyAtEdges }: WfcDef,
  region: Rect,
): Rect {
  const map = unionBox(boxOf(layer.chunks), region) ?? region;
  if (constraints.length > 0 || edges || onlyAtEdges) return map;
  const x = Math.max(map.x, region.x - REACH);
  const y = Math.max(map.y, region.y - REACH);
  const right = Math.min(map.x + map.width, region.x + region.width + REACH);
  const bottom = Math.min(map.y + map.height, region.y + region.height + REACH);
  return { x, y, width: right - x, height: bottom - y };
}

/** What has no name is called in messages what it is about. The tiles in quotes become pictures there. */
const titled = (def: WfcDef, constraint: Constraint): string => {
  const tiles = tilesOfConstraint(constraint).map((ref) => `"${def.names?.[ref] ?? ref}"`);
  return `${"count" in constraint ? t.wfc.count : t.wfc.path} ${tiles.join(", ")}`;
};

/** The rules and the tile set as a worker can have them. */
export function plainRules(
  def: WfcDef,
  tileset: LayerTarget["tileset"],
): Pick<Job, "rules" | "tileset"> {
  const constraints = def.constraints?.map((constraint) => ({
    ...constraint,
    name: constraint.name || titled(def, constraint),
  }));
  return {
    rules: { ...def, ...(constraints && { constraints }) },
    tileset: { ...tileset.def, collision: {}, occlusion: {}, areas: {} },
  };
}

export function jobOf({ target, rules }: Basis, region: Rect, keep: readonly CellPosition[]): Job {
  const { layer, tileset } = target;
  const def = rules as unknown as WfcDef;
  const area = areaOf(target, def, region);
  if (area.width * area.height > MAX_AREA) {
    throw new UserError(t.wfc.tooLarge(area.width, area.height, MAX_AREA));
  }
  const cells = Uint32Array.from(cellsIn(area), ({ x, y }) => layer.get(x, y));
  return { ...plainRules(def, tileset), area, cells, region, keep };
}

/** How much of the map around a region goes into a sample: more than any square that is learned from it. */
const AROUND = 4;
const LEAST = 3;

/**
 * What shows how the map goes on around a region: the region with a frame, or only the four sides of the frame while
 * something in the region is not painted yet, which is not to be learned.
 */
export function surroundings(target: LayerTarget, region: Rect): readonly Rect[] {
  const map = mapBox(target);
  if (!map) return [];
  const x = Math.max(map.x, region.x - AROUND);
  const y = Math.max(map.y, region.y - AROUND);
  const right = Math.min(map.x + map.width, region.x + region.width + AROUND);
  const bottom = Math.min(map.y + map.height, region.y + region.height + AROUND);
  const [width, height] = [right - x, bottom - y];
  const [endX, endY] = [region.x + region.width, region.y + region.height];
  const isPainted = (box: Rect) =>
    Math.min(box.width, box.height) >= LEAST &&
    ![...cellsIn(box)].some((cell) => target.layer.get(cell.x, cell.y) === EMPTY);
  const whole = { x, y, width, height };
  if (isPainted(whole)) return [whole];
  return [
    { x, y, width, height: region.y - y },
    { x, y: endY, width, height: bottom - endY },
    { x, y, width: region.x - x, height },
    { x: endX, y, width: right - endX, height },
  ].filter(isPainted);
}
