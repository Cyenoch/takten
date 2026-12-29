import { defineRuntimeResource, type DeterministicRng, type EntityId } from "@takten/ecs";
import type { App, AppBuilder, Capabilities } from "@takten/core";
import type { Vec2 } from "@takten/math";

import type { NavAreas } from "./areas";
import type { Block, ConnectedLink, MapBlocks } from "./blocks";
import { Navigation, NavigationInternals, type NavigationInternalsValue } from "./layer";
import type { NavigationStats } from "./steering";
import type { NavSurroundings } from "./surroundings";

export { Navigation, NavigationInternals, type NavigationInternalsValue };

/** The same device backs movement, manual crossing checks and queries after restore. */
export const NavigationCache = defineRuntimeResource<"NavigationCache", NavigationDevice>(
  "NavigationCache",
  { onRestore: (device) => device.invalidate() },
);

export interface NavFilter {
  /** Horizontal queries stay on this zero-based floor. Default: 0. */
  readonly floor?: number;
  /** Bits of the area and link layers that may be used. Default: 1. */
  readonly layers?: number;
  /** Body radius to keep clear of walls. Default: 0. */
  readonly radius?: number;
}

export interface NavPathOptions extends NavFilter {
  /** Destination floor. Defaults to the starting floor. */
  readonly goalFloor?: number;
  /** Without a way to the goal, return the path to the closest point there is a way to. Default: false. */
  readonly partial?: boolean;
  /** No path costs more than this, in world units of normal ground. A `partial` one ends where it is used up. */
  readonly maxCost?: number;
}

export interface NavPoint extends Vec2 {
  /** Floor occupied after this leg. */
  readonly floor: number;
  /** The `NavLink` that leads to this point from the one before, or null when it is walked to. */
  readonly link: EntityId | null;
}

export interface NavPath {
  /** Straight legs from the start, which is not included. */
  readonly points: readonly NavPoint[];
  /** The path ends at the closest reachable point instead of the goal. */
  readonly partial: boolean;
  /** Length in world units, weighted by the cost of the ground and the links. */
  readonly cost: number;
}

export interface NavRayHit extends Vec2 {
  /** Points back into the map. */
  readonly nx: number;
  readonly ny: number;
  /** How far along the line, 0 to 1. */
  readonly fraction: number;
}

/**
 * Queries on the app's navigation map. Positions are world coordinates. They see the current map, links and
 * carving obstacles, and only those: for colliders ask `Physics2D`.
 */
export interface NavigationApi {
  readonly areas: NavAreas;
  /** Whether a floor is present in the current map, including after a grid reset. */
  hasFloor(floor: number): boolean;
  /** Changes whenever paths may have changed; equal maps have equal versions. */
  readonly version: number;
  /** Work of the last step, for tuning `searchBudget`. */
  readonly stats: NavigationStats;
  /** Advance to an absolute expansion count. Reusing a workspace invalidates its previous search. */
  beginReachability(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    maxCost: number,
    workspace?: object,
    floors?: Pick<NavPathOptions, "floor" | "goalFloor">,
  ): PathSearch & { reaches(x: number, y: number): boolean };
  findPath(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options?: NavPathOptions,
  ): NavPath | null;
  /** Whether a body can walk in a straight line. The spot it starts on is not tested. */
  lineOfSight(x0: number, y0: number, x1: number, y1: number, filter?: NavFilter): boolean;
  /** Where a point walking in a straight line leaves the map. */
  raycast(x0: number, y0: number, x1: number, y1: number, filter?: NavFilter): NavRayHit | null;
  /**
   * The area of the ground at a position, with what obstacles make of it; 0 where there is none. `areas` tells its cost.
   * A mesh has ground only as far as bodies of `radius` get.
   */
  areaAt(x: number, y: number, radius?: number, floor?: number): number;
  /** The closest walkable point, or null when the map has none. */
  closestPoint(x: number, y: number, filter?: NavFilter): Vec2 | null;
  /** A random walkable point, every spot being equally likely. Pass `world.rng` in the simulation. */
  randomPoint(rng: DeterministicRng, filter?: NavFilter): Vec2 | null;
}

/** Where a line left the map. @internal */
export interface TraceHit {
  fraction: number;
  nx: number;
  ny: number;
}

/** Reused output of a path search: points after the start, with the cost of getting to each and its link, or 0. */
export class PathBuffer {
  readonly x: number[] = [];
  readonly y: number[] = [];
  readonly floor: number[] = [];
  readonly cost: number[] = [];
  readonly link: number[] = [];
  partial = false;

  get length(): number {
    return this.x.length;
  }

  get totalCost(): number {
    return this.cost.reduce((sum, cost) => sum + cost, 0);
  }

  clear(): void {
    this.truncate(0);
    this.partial = false;
  }

  truncate(length: number): void {
    this.x.length = length;
    this.y.length = length;
    this.floor.length = length;
    this.cost.length = length;
    this.link.length = length;
  }

  push(x: number, y: number, cost: number, link = 0, floor = 0): void {
    this.x.push(x);
    this.y.push(y);
    this.floor.push(floor);
    this.cost.push(cost);
    this.link.push(link);
  }
}

/** A path search that can go on in a later step. */
export interface PathSearch {
  /** How many it has looked at. A search always counts the same, whatever is cached. */
  readonly nodes: number;
  /** Another search has used its memory since: begin it again. */
  readonly lost: boolean;
  /**
   * Goes on until it has looked at `most` nodes in total. Returns undefined when that is not enough,
   * else whether there is a path.
   */
  advance(most: number): boolean | undefined;
}

/** Where a flow field leads, and for whom. */
export interface FlowGoal {
  readonly x: number;
  readonly y: number;
  readonly floor: number;
  readonly layers: number;
  readonly radius: number;
}

/** A goal with the key that `flowKey` gives it on the map as it is. */
export interface KeyedGoal extends FlowGoal {
  readonly key: string;
}

/** A backend keeps this many more flow fields than are in use, for when a rollback goes back to one. */
export const SPARE_FIELDS = 4;

/** Reused output of `flowTarget`. */
export interface FlowTarget {
  x: number;
  y: number;
  /** Link to take at (x, y) to (exitX, exitY), or 0. */
  link: number;
  exitX: number;
  exitY: number;
  exitFloor: number;
  /**
   * Set it to what the agent's last call returned, or -1; any whole number. A mesh changes direction only for a cheaper way, so an
   * agent never turns back and forth.
   */
  node: number;
  /** Nodes of the field that the answer needed, and whether these are all it has. */
  nodes: number;
  whole: boolean;
}

/** `null`: there is no way. `undefined`: the part of the field that may be used does not tell. */
export type FlowAnswer = true | null | undefined;

/**
 * What a backend implements. Results must be functions of the Arena alone: data derived from it may be cached
 * outside as long as `refresh` notices every change.
 */
export interface NavigationDevice {
  readonly floors: number;
  readonly version: number;
  /** Where the map changed. */
  readonly blocks: MapBlocks;
  /** Changes with everything that concerns the whole map, like the meaning of its areas. */
  readonly general: number;
  /** Squares with ground that share a number in `blocks`. */
  squaresOf(block: number): readonly Block[];
  /** How far beside its way a change of the map can matter for a body, beyond what `blocks` already counts. */
  reachOf(radius: number): number;
  /** No way between two points is cheaper than this times their distance. */
  readonly leastCost: number;
  /** Regions of a mesh that were baked, or prepared for searches, since the start. It depends on what is cached. */
  readonly built: number;
  /** Brings derived data up to date with the Arena. The plugin calls it before every query. */
  refresh(): void;
  /** The map or the areas were edited or restored: the next `refresh` must look at all of it. */
  invalidate(): void;
  /** Area at a position, whoever may walk there. */
  areaAt(x: number, y: number, radius: number, floor: number): number;
  /** Number of the cell at a position, or -1 where an agent with these layers may not be. */
  regionAt(x: number, y: number, layers: number, radius: number, floor: number): number;
  /** Directed links whose two attached cells and layers allow this body. */
  linksFor(layers: number, radius: number): readonly ConnectedLink[];
  /** Cost of walking in a straight line, or Infinity (and `hit`, if given) when it leaves the map. */
  trace(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    floor: number,
    hit?: TraceHit,
  ): number;
  /**
   * Like `trace`, with no more room around the line than the legs of a path are sure to have: on a grid, only the
   * centre of the body counts.
   */
  legCost(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    floor: number,
    hit?: TraceHit,
  ): number;
  /** Moves a body, sliding along the edge of the map. */
  slide(
    x: number,
    y: number,
    dx: number,
    dy: number,
    layers: number,
    radius: number,
    out: Vec2,
    floor: number,
  ): void;
  closest(x: number, y: number, layers: number, radius: number, out: Vec2, floor: number): boolean;
  random(rng: DeterministicRng, layers: number, radius: number, out: Vec2, floor: number): boolean;
  search(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
  ): boolean;
  /** One active search per workspace. Omitting it selects the agent workspace. */
  beginSearch(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
    workspace?: object,
  ): PathSearch;
  /** Flow fields in use at once. */
  readonly maxFlowFields: number;
  /** Goals with the same key share a flow field. Undefined for a goal that is not walkable: it never gets one. */
  flowKey(goal: FlowGoal): string | undefined;
  /**
   * Next point on the way to a goal that many agents share, from the first `limit` nodes around the goal. The
   * answer does not depend on how many of them are known already.
   */
  flowTarget(
    x: number,
    y: number,
    goal: KeyedGoal,
    limit: number,
    out: FlowTarget,
    floor: number,
  ): FlowAnswer;
  /**
   * Only where a whole field is cheap to bring up to date after small changes of the map: searches the first `limit` nodes,
   * or all if there are fewer, and returns how many.
   */
  growFlow?(goal: KeyedGoal, limit: number): number;
}

export type SearchReason =
  | "new goal"
  | "goal moved"
  | "way closed"
  | "way costs more"
  | "maybe a shorter way"
  | "other layers or radius"
  | "new start without a path"
  | "pushed off the path"
  | "end of the remembered path";

/** Moves the agents that do not move their transform themselves. */
export interface NavMover {
  /** Whether the remaining displacement to a waypoint is below the resolution of this mover. */
  atPoint(entity: EntityId, x: number, y: number, tx: number, ty: number): boolean;
  /** Before steering: gives agents the velocity they really have. */
  read(): void;
  /** After steering: moves them with the velocity they should have. */
  drive(): void;
}

export interface NavigationBackend {
  readonly name: string;
  readonly capabilities: Capabilities;
  /** Registers what the backend needs, e.g. Arena resources for the map and a service for editing it. */
  register(b: AppBuilder<any, any>): void;
  create(app: App, areas: NavAreas, surroundings: NavSurroundings): NavigationDevice;
}
