import { sites, routes, motion } from "@project/tables";
import { detHypot, v2, type Vec3 } from "@takten/math";
import type { TablesApi } from "@takten/tables";

export const valleyScene = "scenes/valley.scene";
export const storey = 3.2;
export const stationScale = 2.5;
export const relief = [
  [-256, 20],
  [-208, 20],
  [-192, 16],
  [-144, 16],
  [-116, 9],
  [-76, 9],
  [-52, 2],
  [0, 2],
  [12, 0],
  [56, 0],
  [96, 8],
  [136, 8],
  [164, 15],
  [220, 15],
  [244, 20],
  [256, 20],
] as const;

export function elevation(z: number) {
  for (let i = 1; i < relief.length; i++) {
    const [end, high] = relief[i]!;
    if (z > end) continue;
    const [start, low] = relief[i - 1]!;
    return low + (high - low) * v2.clamp((z - start) / (end - start), 0, 1);
  }
  return 20;
}

export function operatorFootOffset(tables: TablesApi) {
  const body = tables.get(motion, "operator");
  return body.radius + body.standingHalfHeight + 0.016;
}

// The interaction origin is on the front panel, facing away from the station.
export function binPosition(site: Vec3) {
  return { x: site.x - 8, y: site.y, z: site.z + 15.5 };
}
export function binApproach(pose: Vec3) {
  const z = pose.z + 1.5;
  return { x: pose.x, y: elevation(z), z };
}

export function anchors(site: Vec3) {
  const { x, y, z } = site;
  return [
    { name: "weapon", kind: "weapon", x, y, z: z + 6 },
    { name: "medicine", kind: "medicine", x: x - 11, y, z: z - 5 },
    { name: "upper", kind: "floor", x: x - 10, y: y + storey, z: z + 5 },
    { name: "roof", kind: "floor", x, y: y + 2 * storey, z },
  ] as const;
}
type GroundPoint = Pick<Vec3, "x" | "z">;
export function valleyMap(tables: TablesApi) {
  const districts = tables
    .all(sites)
    .map(({ id, en, cn, tier, valleyX: x, valleyZ: z }) => ({
      id,
      en,
      cn,
      tier,
      x,
      z,
      y: elevation(z),
    }))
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
      height: elevation(z),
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
      const z = (from.z + to.z) / 2;
      return { x: (from.x + to.x) / 2, z, y: elevation(z) };
    });
  return { districts, roads, outposts, elevation, floorAt, chart };
}
export type Valley = ReturnType<typeof valleyMap>;
