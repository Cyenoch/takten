export {
  PathEndReached,
  PathFollow,
  PathMarkerReached,
  followPath,
  pathDrive2D,
  pathPlugin,
  type FollowOptions,
} from "./follow";
export { PATH_LOOP, PATH_ONCE, PATH_PING_PONG } from "./motion";
export type { BakedTerrain, TerrainProfile } from "./terrain";
export { PathTerrain2D, pathTerrainPlugin } from "./terrainPlugin";
export {
  Paths,
  samplePoints,
  type PathDef,
  type PathMarker,
  type PathPlace,
  type PathsApi,
} from "./paths";
