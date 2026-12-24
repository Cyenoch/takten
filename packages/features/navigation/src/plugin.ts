import { defineRuntimeResource, type EntityId, type World } from "@takten/ecs";
import { withCapacity, type Plugin } from "@takten/core";
import type { Vec2 } from "@takten/math";

import { NavAreaTable, NavAreas, type NavArea } from "./areas";
import {
  NavAgent,
  NavAvoidance,
  NavLink,
  NavLinkEntered,
  NavObstacle,
  NavPathChanged,
  NavStatusChanged,
  NavWaypointReached,
} from "./components";
import {
  NavigationInternals,
  PathBuffer,
  type NavPoint,
  type NavigationApi,
  type NavigationBackend,
  type NavigationDevice,
  type NavigationInternalsValue,
} from "./contract";
import { NavAgentSearch } from "./agentSearch";
import { NavSeenMap } from "./changes";
import { NavFlowFields } from "./flowFields";
import { provideNavigation } from "./layer";
import { createSteering, type NavigationStats } from "./steering";
import { NavSurroundings } from "./surroundings";

export interface NavigationOptions {
  /** `gridNavigation(...)` or `meshNavigation(...)`. */
  readonly backend: NavigationBackend;
  /** Kinds of ground by number, 1 to 63; see `NavAreas.set`. */
  readonly areas?: Readonly<Record<number, NavArea>>;
  /**
   * Nodes that path searches of agents may look at in a step: a search that needs more goes on in the next step, and the
   * others wait. It must be the same on every machine. Default: 2000.
   */
  readonly searchBudget?: number;
  /**
   * Nodes by which the flow fields may spread from their goals in a step, shared between them. Until a field gets to an
   * agent, that one waits, or looks for a path of its own after half a second. It must be the same on every machine.
   * Default: 4000.
   */
  readonly flowBudget?: number;
  /**
   * Most entities with each component, up to 65535. The Arena and every snapshot hold room for all of them, whether
   * they are used or not.
   */
  readonly capacity?: {
    /** `NavAgent`, 338 bytes each. Default: 1024. */
    readonly agents?: number;
    /** `NavAvoidance`, 35 bytes each. Default: 1024. */
    readonly avoidance?: number;
    /** `NavObstacle`, 162 bytes each. Default: 256. */
    readonly obstacles?: number;
    /** `NavLink`, 65 bytes each. Default: 256. */
    readonly links?: number;
  };
}

const NO_STATS: NavigationStats = {
  nodes: 0,
  searches: 0,
  waiting: 0,
  longestWait: 0,
  flowNodes: 0,
  flowFields: 0,
  repeated: 0,
  built: 0,
};

/** Tells the device that the Arena was restored. */
const NavigationCache = defineRuntimeResource<"NavigationCache", NavigationDevice>(
  "NavigationCache",
  { onRestore: (device) => device.invalidate() },
);

/** Provides `Navigation` and moves every `NavAgent` in `update`. */
export function navigationPlugin({
  backend,
  areas = {},
  capacity = {},
  searchBudget = 2000,
  flowBudget = 4000,
}: NavigationOptions): Plugin {
  return {
    name: "navigation",
    requires: ["transform"],
    build(b) {
      b.component(
        withCapacity("navigation", "agents", NavAgent, capacity.agents),
        withCapacity("navigation", "avoidance", NavAvoidance, capacity.avoidance),
        withCapacity("navigation", "obstacles", NavObstacle, capacity.obstacles),
        withCapacity("navigation", "links", NavLink, capacity.links),
      )
        .resource(NavAreaTable, NavSeenMap, NavFlowFields, NavAgentSearch, NavigationCache)
        .event(NavStatusChanged, NavPathChanged, NavWaypointReached, NavLinkEntered);
      backend.register(b);
      const { name, capabilities } = backend;

      provideNavigation(
        b,
        name,
        capabilities,
        (app) => {
          const { world } = app;
          const table = new NavAreas(world.resource(NavAreaTable), () => device.invalidate());
          const surroundings = new NavSurroundings(world);
          const device: NavigationDevice = backend.create(app, table, surroundings);
          for (const [area, settings] of Object.entries(areas)) table.set(Number(area), settings);
          world.setResource(NavigationCache, device);
          return {
            device,
            surroundings,
            areas: table,
            stats: NO_STATS,
            mover: null,
            onSearch: null,
          };
        },
        createApi,
      );

      b.system("update", "navigation.steer", (app) => {
        const internals = app.get(NavigationInternals);
        app.registerBudget("navigation", "search", "work", searchBudget, () => ({
          used: internals.stats.nodes,
          capacity: searchBudget,
        }));
        app.registerBudget("navigation", "flow", "work", flowBudget, () => ({
          used: internals.stats.flowNodes,
          capacity: flowBudget,
        }));
        const steer = createSteering(
          app,
          searchBudget,
          flowBudget,
          (stats) => (internals.stats = stats),
        );
        return (_world: World, dt: number) => {
          internals.mover?.read();
          steer(dt);
          internals.mover?.drive();
        };
      });
    },
  };
}

function createApi(internals: NavigationInternalsValue): NavigationApi {
  const { device, areas } = internals;
  const buffer = new PathBuffer();

  const pathCost = (): number => buffer.cost.reduce((sum, cost) => sum + cost, 0);

  /** Ends the path in `buffer` where its cost reaches `budget`; a link is taken whole or not at all. */
  const cut = (x: number, y: number, budget: number, layers: number, radius: number): void => {
    let left = budget;
    for (let i = 0; i < buffer.length; i++) {
      const nx = buffer.x[i] as number;
      const ny = buffer.y[i] as number;
      const cost = buffer.cost[i] as number;
      if (cost > left) {
        let reach = 0;
        let used = 0;
        for (let step = 0.5; buffer.link[i] === 0 && step > 1e-9; step /= 2) {
          const at = reach + step;
          const [tx, ty] = [x + (nx - x) * at, y + (ny - y) * at];
          const part = device.legCost(x, y, tx, ty, layers, radius);
          // Only the way back to the map leads over something else: as normal ground.
          const way = part < Infinity ? part : cost * at;
          if (way > left) continue;
          reach = at;
          used = way;
        }
        buffer.truncate(i);
        buffer.push(x + (nx - x) * reach, y + (ny - y) * reach, used);
        buffer.partial = true;
        return;
      }
      left -= cost;
      x = nx;
      y = ny;
    }
  };

  return {
    areas,
    get version() {
      device.refresh();
      return device.version;
    },
    get stats() {
      return internals.stats;
    },
    beginReachability(x0, y0, x1, y1, maxCost, workspace) {
      if (!(Number.isFinite(maxCost) && maxCost >= 0))
        throw new Error("[navigation] expected a finite reachability cost");
      device.refresh();
      const path = new PathBuffer();
      const run = device.beginSearch(
        x0,
        y0,
        x1,
        y1,
        { layers: 1, radius: 0, partial: false, maxCost },
        path,
        workspace ?? path,
      );
      const version = device.version;
      const lost = () => run.lost || device.version !== version;
      const checkCurrent = () => {
        if (lost())
          throw new Error(
            "[navigation] reachability search superseded by a map or workspace change",
          );
      };
      return {
        get nodes() {
          return run.nodes;
        },
        get lost() {
          return lost();
        },
        reaches(x, y) {
          checkCurrent();
          const extra = device.trace(x1, y1, x, y, 1, 0);
          return path.cost.reduce((sum, cost) => sum + cost, extra) <= maxCost;
        },
        advance(limit) {
          checkCurrent();
          const result = run.advance(limit);
          return (
            result && !path.partial && path.cost.reduce((sum, cost) => sum + cost, 0) <= maxCost
          );
        },
      };
    },
    findPath(x0, y0, x1, y1, options = {}) {
      const { layers = 1, radius = 0, partial = false, maxCost = Infinity } = options;
      device.refresh();
      if (!device.search(x0, y0, x1, y1, { layers, radius, partial, maxCost }, buffer)) return null;
      let cost = pathCost();
      if (cost > maxCost) {
        if (!partial) return null;
        cut(x0, y0, maxCost, layers, radius);
        cost = pathCost();
      }
      const points = buffer.x.map((x, i): NavPoint => {
        const link = buffer.link[i] as number;
        return { x, y: buffer.y[i] as number, link: link === 0 ? null : (link as EntityId) };
      });
      return { points, partial: buffer.partial, cost };
    },
    lineOfSight(x0, y0, x1, y1, { layers = 1, radius = 0 } = {}) {
      device.refresh();
      return device.trace(x0, y0, x1, y1, layers, radius) < Infinity;
    },
    raycast(x0, y0, x1, y1, { layers = 1, radius = 0 } = {}) {
      device.refresh();
      const hit = { fraction: 1, nx: 0, ny: 0 };
      if (device.trace(x0, y0, x1, y1, layers, radius, hit) < Infinity) return null;
      const { fraction } = hit;
      return { ...hit, x: x0 + (x1 - x0) * fraction, y: y0 + (y1 - y0) * fraction };
    },
    areaAt(x, y, radius = 0) {
      device.refresh();
      return device.areaAt(x, y, radius);
    },
    closestPoint(x, y, { layers = 1, radius = 0 } = {}) {
      device.refresh();
      const out: Vec2 = { x: 0, y: 0 };
      return device.closest(x, y, layers, radius, out) ? out : null;
    },
    randomPoint(rng, { layers = 1, radius = 0 } = {}) {
      device.refresh();
      const out: Vec2 = { x: 0, y: 0 };
      return device.random(rng, layers, radius, out) ? out : null;
    },
  };
}
