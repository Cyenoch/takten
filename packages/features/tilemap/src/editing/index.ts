export { MAX_AREAS } from "@takten/navigation";

export { MAX_SOURCES } from "../cell";
export { boxOf, unionBox } from "../map";
export { nextSourceOf, withSources } from "../tileset";
export { paintCommand } from "./commands";
export type { GeneratedMapPreview } from "./conversion";
export { layerEntityId } from "./create";
export { generatedMapOf, tilemapOf } from "./kinds";
export {
  inspectLayerDelete,
  remapImportedLayers,
  mapPathOf,
  movedIndex,
  type LayerDeletePlan,
  type LayerEntityUse,
} from "./layers";
export { copyCells, moveCells, rectangleCells, type MovedCells } from "./selection";
export {
  createStroke,
  outlinesOf,
  type Stroke,
  type StrokeOptions,
  type StrokePaint,
  type StrokeShape,
} from "./stroke";
export {
  terrainZones,
  tileDefOf,
  withAlternative,
  withoutAlternative,
  withPartRenamed,
  withSourceSize,
  withTerrainRenamed,
  withTerrainSetRenamed,
  withTerrainZone,
  withTiles,
  type TerrainZone,
  type TileChange,
  type TileSetPart,
} from "./tiles";
