import type { EntityId, World } from "@takten/ecs";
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
  NavigationCache,
  type NavigationInternalsValue,
} from "./contract";
import { NavAgentSearch } from "./agentSearch";
import { NavSeenMap } from "./changes";
import { cutPath } from "./derive";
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
    /** `NavAgent`, 364 bytes each. Default: 1024. */
    readonly agents?: number;
    /** `NavAvoidance`, 35 bytes each. Default: 1024. */
    readonly avoidance?: number;
    /** `NavObstacle`, 164 bytes each. Default: 256. */
    readonly obstacles?: number;
    /** `NavLink`, 69 bytes each. Default: 256. */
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
  const hasFloor = (floor: number) =>
    Number.isInteger(floor) && floor >= 0 && floor < device.floors;
  function checkFloor(floor: number) {
    if (!hasFloor(floor))
      throw new Error(`[navigation] floor ${floor} outside 0..${device.floors - 1}`);
  }

  return {
    areas,
    hasFloor,
    get version() {
      device.refresh();
      return device.version;
    },
    get stats() {
      return internals.stats;
    },
    beginReachability(x0, y0, x1, y1, maxCost, workspace, { floor = 0, goalFloor = floor } = {}) {
      checkFloor(floor);
      checkFloor(goalFloor);
      if (!(Number.isFinite(maxCost) && maxCost >= 0))
        throw new Error("[navigation] expected a finite reachability cost");
      device.refresh();
      const path = new PathBuffer();
      const run = device.beginSearch(
        x0,
        y0,
        x1,
        y1,
        { layers: 1, radius: 0, partial: false, maxCost, floor, goalFloor },
        path,
        workspace ?? path,
      );
      const version = device.version;
      const lost = () => {
        device.refresh();
        return run.lost || device.version !== version;
      };
      const checkCurrent = () => {
        if (lost())
          throw new Error(
            "[navigation] reachability search superseded by a map or workspace change",
          );
      };
      let cost: number | undefined;
      return {
        get nodes() {
          return run.nodes;
        },
        get lost() {
          return lost();
        },
        reaches(x, y) {
          checkCurrent();
          if (cost === undefined || cost > maxCost) return false;
          return cost + device.trace(x1, y1, x, y, 1, 0, goalFloor) <= maxCost;
        },
        advance(limit) {
          checkCurrent();
          if (cost === undefined) {
            const found = run.advance(limit);
            if (found === undefined) return undefined;
            cost = found && !path.partial ? path.totalCost : Infinity;
          }
          return cost <= maxCost;
        },
      };
    },
    findPath(x0, y0, x1, y1, options = {}) {
      const {
        layers = 1,
        radius = 0,
        partial = false,
        maxCost = Infinity,
        floor = 0,
        goalFloor = floor,
      } = options;
      checkFloor(floor);
      checkFloor(goalFloor);
      device.refresh();
      if (
        !device.search(
          x0,
          y0,
          x1,
          y1,
          { layers, radius, partial, maxCost, floor, goalFloor },
          buffer,
        )
      )
        return null;
      let cost = buffer.totalCost;
      if (cost > maxCost) {
        if (!partial) return null;
        cost = cutPath(buffer, x0, y0, maxCost, (ax, ay, bx, by, plane) =>
          device.legCost(ax, ay, bx, by, layers, radius, plane),
        );
      }
      if (buffer.length === 0) buffer.push(x0, y0, 0, 0, floor);
      const points = buffer.x.map((x, i): NavPoint => {
        const link = buffer.link[i] as number;
        return {
          x,
          y: buffer.y[i] as number,
          floor: buffer.floor[i]!,
          link: link === 0 ? null : (link as EntityId),
        };
      });
      return { points, partial: buffer.partial, cost };
    },
    lineOfSight(x0, y0, x1, y1, { layers = 1, radius = 0, floor = 0 } = {}) {
      checkFloor(floor);
      device.refresh();
      return device.trace(x0, y0, x1, y1, layers, radius, floor) < Infinity;
    },
    raycast(x0, y0, x1, y1, { layers = 1, radius = 0, floor = 0 } = {}) {
      checkFloor(floor);
      device.refresh();
      const hit = { fraction: 1, nx: 0, ny: 0 };
      if (device.trace(x0, y0, x1, y1, layers, radius, floor, hit) < Infinity) return null;
      const { fraction } = hit;
      return { ...hit, x: x0 + (x1 - x0) * fraction, y: y0 + (y1 - y0) * fraction };
    },
    areaAt(x, y, radius = 0, floor = 0) {
      checkFloor(floor);
      device.refresh();
      return device.areaAt(x, y, radius, floor);
    },
    closestPoint(x, y, { layers = 1, radius = 0, floor = 0 } = {}) {
      checkFloor(floor);
      device.refresh();
      const out: Vec2 = { x: 0, y: 0 };
      return device.closest(x, y, layers, radius, out, floor) ? out : null;
    },
    randomPoint(rng, { layers = 1, radius = 0, floor = 0 } = {}) {
      checkFloor(floor);
      device.refresh();
      const out: Vec2 = { x: 0, y: 0 };
      return device.random(rng, layers, radius, out, floor) ? out : null;
    },
  };
}
