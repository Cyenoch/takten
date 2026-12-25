import { sites, routes, motion } from "@project/tables";
import { detHypot, v2, type Vec3 } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import {
  BASIN_SURFACE_Y,
  SITE_PADS,
  elevation,
  relief,
  stationScale,
  storey,
  surfaceAt,
} from "./valleyCatalog";

export {
  BASIN_BED_Y,
  BASIN_RADIUS,
  BASIN_SURFACE_Y,
  BASIN_X,
  BASIN_Z,
  RIM_CELLS,
  RIM_HALF,
  RIM_SIZE,
  SITE_PADS,
  VALLEY_CELLS,
  VALLEY_CELL_SIZE,
  VALLEY_HALF,
  VALLEY_SIZE,
  alpineRimHeightfield,
  basinMaskAt,
  bridgeCrossings,
  elevation,
  isBasinSurface,
  padMaskAt,
  relief,
  riverDistAt,
  roadMaskAt,
  stationScale,
  storey,
  surfaceAt,
  valleyGeometryCatalog,
  valleyHeightfield,
  valleyScene,
  valleyTerrain,
  type PadSpec,
} from "./valleyCatalog";

export function operatorFootOffset(tables: TablesApi) {
  const body = tables.get(motion, "operator");
  return body.radius + body.standingHalfHeight + 0.016;
}

// The interaction origin is on the front panel, facing away from the human-scale station.
export function binPosition(site: Vec3) {
  return { x: site.x - 5.5 * stationScale, y: site.y, z: site.z + 7.5 * stationScale };
}
export function binApproach(pose: Vec3) {
  const z = pose.z + 1.5;
  return { x: pose.x, y: elevation(pose.x, z), z };
}

export function anchors(site: Vec3) {
  const { x, y, z } = site;
  return [
    { name: "weapon", kind: "weapon", x, y, z: z + 2.4 * stationScale },
    { name: "medicine", kind: "medicine", x: x - 4.4 * stationScale, y, z: z - 2.0 * stationScale },
    {
      name: "upper",
      kind: "floor",
      x: x - 4.0 * stationScale,
      y: y + storey,
      z: z + 2.0 * stationScale,
    },
    { name: "roof", kind: "floor", x, y: y + 2 * storey, z },
  ] as const;
}

type GroundPoint = Pick<Vec3, "x" | "z">;
export function valleyMap(tables: TablesApi) {
  const districts = tables
    .all(sites)
    .map(({ id, en, cn, tier, valleyX: x, valleyZ: z }) => {
      const pad = SITE_PADS.find((p) => p.id === id);
      const y = id === "basin" ? BASIN_SURFACE_Y : (pad?.y ?? elevation(x, z));
      return {
        id,
        en,
        cn,
        tier,
        x,
        z,
        y,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const roads = tables.all(routes).flatMap((route) => {
    const stops = route.sites.map((name) => districts.find((d) => d.id === name)!);
    return stops.slice(1).map((to, i) => ({ from: stops[i]!, to }));
  });
  function floorAt({ x, y, z }: Vec3) {
    const building = districts.find(
      (site) =>
        Math.abs(x - site.x) <= 7.2 * stationScale && Math.abs(z - site.z) <= 4.8 * stationScale,
    );
    return building ? v2.clamp(Math.floor((y - building.y + 0.1) / storey), 0, 2) : 0;
  }
  function chart(
    focus: GroundPoint,
    span: 64 | 512,
    hotZone: string,
    packages: readonly (Vec3 & { round: number; landing: number })[] = [],
  ) {
    const limit = (512 - span) / 2;
    const left = v2.clamp(focus.x, -limit, limit) - span / 2;
    const top = v2.clamp(focus.z, -limit, limit) - span / 2;
    const project = ({ x, z }: GroundPoint) => ({
      u: (x - left) / span,
      v: (z - top) / span,
      height: elevation(x, z),
    });
    const landmarks = districts.map((d) => ({ ...d, ...project(d), hot: d.id === hotZone }));
    return {
      left,
      top,
      span,
      project,
      landmarks,
      packages: packages.map((p) => ({ ...p, ...project(p) })),
      outposts: outposts.map(project),
      roads: roads.map(({ from, to }) => [project(from), project(to)]),
      contours: relief.map(([z]) => project({ x: left, z })),
    };
  }
  const outposts = roads
    .filter(({ from, to }) => detHypot(from.x - to.x, from.z - to.z) > 150)
    .map(({ from, to }) => {
      const x = (from.x + to.x) / 2;
      const z = (from.z + to.z) / 2;
      return { x, z, y: elevation(x, z) };
    });
  return { districts, roads, outposts, elevation, surfaceAt, floorAt, chart };
}
export type Valley = ReturnType<typeof valleyMap>;
