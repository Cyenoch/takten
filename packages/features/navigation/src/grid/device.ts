import type { DeterministicRng } from "@takten/ecs";
import { detHypot, v2, type Vec2 } from "@takten/math";

import { AREA_BLOCKED, MAX_AREAS, type NavAreas } from "../areas";
import { BLOCKS_PER_SIDE, MapBlocks, type Block } from "../blocks";
import {
  SPARE_FIELDS,
  type FlowAnswer,
  type FlowGoal,
  type FlowTarget,
  type NavPathOptions,
  type NavigationDevice,
  PathBuffer,
  type PathSearch,
  type TraceHit,
} from "../contract";
import { cutPath, InputWatch, PathWriter, slide } from "../derive";
import type { MeshShape } from "../mesh/bake";
import { Feeds, shapesOf, type NavMeshFeed } from "../mesh/source";
import { sameLink, type NavSurroundings } from "../surroundings";
import { OpenList } from "../openList";
import { GridFlow } from "./flow";
import { GridGates } from "./gates";
import type { NavGrid } from "./grid";
import {
  COST_STRAIGHT,
  GridSearch,
  octile,
  routeLinks,
  type GridDiagonals,
  type GridPoint,
  type GridWork,
} from "./search";
import { GridSteps } from "./steps";
import { traceBody, traceLine } from "./trace";
import { GridView, blockCells, type GridLink } from "./view";

/** The way to one or more goal cells from everywhere. */
export interface FlowField {
  /** Primary (lowest sorted) valid goal cell; equals the single goal when called with one cell. */
  readonly goal: number;
  /** All valid, deduplicated goal cells in ascending order. */
  readonly goals: readonly number[];
  /** Next cell towards the nearest goal, or -1 at any goal and where no goal can be reached. */
  readonly next: Int32Array;
  /** Path cost to the nearest goal, `COST_STRAIGHT` per straight step on normal ground, or Infinity. */
  readonly dist: Float64Array;
}

interface CachedField {
  key: string;
  goals: readonly number[];
  layers: number;
  rings: number;
  /** What it was computed on: the map, its cells at that time, its links and what its areas mean. */
  view: GridView;
  map: number;
  cells: Uint8Array;
  links: readonly GridLink[];
  general: number;
  readonly flow: GridFlow;
  lastUsed: number;
  /** Immutable arrays materialized by `wholeField` for this `(key, layers, rings, map)`. */
  next: Int32Array | undefined;
  dist: Float64Array | undefined;
}

/** Immutable shrunken map view for a specific `(map, layers, rings)` tuple. */
interface Shrunken {
  readonly view: GridView;
  readonly rings: number;
  readonly layers: number;
  readonly map: number;
  lastUsed: number;
}

/** On grids with fewer cells, A* alone is fast enough. */
const LARGE = 1 << 16;
/**
 * So many cells A* may look at before it gets a route over gates to keep to, and one more for each cell of the straight
 * way. In open ground it is done by then.
 */
const TRY = 64;

/** With more changed cells than this, a flow field is computed again. */
const MAX_REPAIRS = 256;

/** Points stay this fraction of a cell inside it, so rounding does not put them into the next one. */
const INSET = 1e-3;

export class GridDevice implements NavigationDevice {
  get floors() {
    return this.grid.floors;
  }
  version = 0;
  general = 0;
  get built(): number {
    return this.gates.reduce((sum, { gates }) => sum + gates.built, 0);
  }
  readonly blocks: MapBlocks;
  private readonly view: GridView;
  private blockedView: GridView | undefined;
  private readonly shrunken: Shrunken[] = [];
  private shrunkenUses = 0;
  /** By view and layers. */
  private readonly gates: { view: GridView; layers: number; gates: GridGates }[] = [];
  /** Counts the maps that `view` has held. */
  private maps = 0;
  /** For queries, and for agents, so that these do not disturb a search that is not finished. */
  private readonly queryWorkspace = {};
  private readonly independent = new WeakMap<object, GridSearch>();
  private readonly agentWorkspace = {};
  private readonly repairList: OpenList;
  private readonly cells: number[] = [];
  private readonly fields: CachedField[] = [];
  private uses = 0;
  private suspect = true;
  private readonly mapWatch = new InputWatch();
  private readonly holeWatch = new InputWatch();
  private readonly aroundWatch = new InputWatch();
  private readonly loaded: Uint8Array;
  private readonly feeds = new Feeds<MeshShape[]>();
  /** Outlines from the feeds, which block the cells they touch. */
  private holes: readonly (readonly number[])[] = [];
  private readonly point: Vec2 = { x: 0, y: 0 };
  private readonly step = { cell: -1, link: -1 };

  constructor(
    readonly grid: NavGrid,
    private readonly areas: NavAreas,
    private readonly around: NavSurroundings,
    readonly maxFlowFields: number,
    seen: Uint8Array,
  ) {
    const size = grid.cells.length;
    this.view = new GridView(size);
    this.blocks = new MapBlocks({
      reset: () => seen.set(this.view.cells),
      record: (block) => this.trackGround(block, seen),
    });
    this.repairList = new OpenList(size);
    this.loaded = new Uint8Array(Math.ceil(size / 4) * 4);
  }

  addFeed(feed: NavMeshFeed): void {
    this.feeds.add(feed);
    this.suspect = true;
  }

  invalidate(): void {
    this.suspect = true;
  }

  private readHoles(): number[][] {
    return this.feeds
      .read(shapesOf)
      .flat()
      .flatMap(({ area, outlines }) => {
        if (area === 0 && outlines.length === 1) return outlines.map((o) => [...o]);
        throw new Error(
          "[navigation] on a grid, feeds may only have holes: ground is set in its cells",
        );
      });
  }

  refresh(): void {
    if (this.feeds.changed()) this.suspect = true;
    const { grid, loaded, view } = this;
    // First what may throw: the next query then tries again.
    const holes = this.suspect ? this.readHoles() : this.holes;
    let changed = this.aroundWatch.changed((out) => this.around.collect(out));
    if (this.suspect) {
      this.suspect = false;
      const shape = this.mapWatch.changed((out) => {
        this.areas.collect(out);
        out.push(grid.cols, grid.rows, grid.floors, grid.cellSize, grid.originX, grid.originY);
      });
      this.holes = holes;
      const cut = this.holeWatch.changed((out) => {
        for (const hole of holes) {
          out.push(hole.length);
          for (const v of hole) out.push(v);
        }
      });
      let same = true;
      for (let i = 0; same && i < grid.cells.length; i++) same = grid.cells[i] === loaded[i];
      if (!same) loaded.set(grid.cells);
      if (shape) {
        this.general = this.mapWatch.hash(0);
        this.gates.length = 0;
        this.shrunken.length = 0;
      }
      changed ||= shape || cut || !same;
    }
    // A rollback that did not touch the map keeps everything derived from it.
    if (!changed) return;
    view.load(grid, [
      ...this.around.carved,
      ...this.holes.map((outline) => ({ area: AREA_BLOCKED, outline, floor: 0 })),
    ]);
    this.connectLinks();
    view.count(this.blocks);
    const version = this.blocks.version(this.general);
    // Edits under a carved wall can leave the effective map unchanged.
    if (version === this.version) return;
    this.version = version;
    this.maps++;
    if (this.shrunken.length > 0) {
      this.shrunken.length = 0;
      for (let i = this.gates.length - 1; i >= 0; i--) {
        if (this.gates[i]?.view !== view) this.gates.splice(i, 1);
      }
    }
  }

  areaAt(x: number, y: number, _radius: number, floor: number): number {
    const cell = this.view.cellAt(x, y, floor);
    return cell < 0 ? AREA_BLOCKED : (this.view.cells[cell] as number);
  }

  /** Compare effective ground at steering boundaries, including carved obstacles and feeds. */
  private trackGround(block: number, seen: Uint8Array): boolean {
    const { cols, rows, cells } = this.view;
    const side = blockCells(cols, rows, this.floors);
    let opened = false;
    for (const { col, row, floor } of this.squaresOf(block)) {
      const offset = floor * this.view.planeSize;
      for (let r = row * side; r < Math.min(rows, (row + 1) * side); r++) {
        for (let c = col * side; c < Math.min(cols, (col + 1) * side); c++) {
          const cell = offset + r * cols + c;
          const before = seen[cell] as number;
          const now = cells[cell] as number;
          if (before === now) continue;
          seen[cell] = now;
          const layers = this.areas.layers(now);
          opened ||=
            layers !== 0 &&
            ((layers & ~this.areas.layers(before)) !== 0 ||
              this.areas.cost(now) < this.areas.cost(before));
        }
      }
    }
    return opened;
  }

  squaresOf(block: number): Required<Block>[] {
    const col = block % BLOCKS_PER_SIDE;
    const { floorRows } = this.blocks;
    const squares: Required<Block>[] = [];
    for (
      let r = Math.floor(block / BLOCKS_PER_SIDE);
      r < this.floors * floorRows;
      r += BLOCKS_PER_SIDE
    ) {
      squares.push({ col, row: r % floorRows, floor: Math.floor(r / floorRows) });
    }
    return squares;
  }

  get leastCost(): number {
    return this.view.leastCost;
  }

  /** Whole cells that a body needs around the one it stands in. What is left of its radius fits into half a cell. */
  ringsOf(radius: number): number {
    if (!Number.isFinite(radius) || radius < 0) {
      throw new Error(
        `[navigation] radius must be a non-negative finite number, got ${String(radius)}`,
      );
    }
    return Math.max(0, Math.ceil(radius / this.view.cellSize - 0.5 - 1e-9));
  }

  reachOf(radius: number): number {
    return this.ringsOf(radius) * this.view.cellSize;
  }

  /** Shared zero-open-cell view for radii or layer masks that leave the entire map impassable. */
  private allBlockedView(): GridView {
    let blocked = this.blockedView;
    if (!blocked) {
      blocked = new GridView(this.grid.cells.length);
      this.blockedView = blocked;
    }
    blocked.cols = this.view.cols;
    blocked.rows = this.view.rows;
    blocked.floors = this.view.floors;
    blocked.cellSize = this.view.cellSize;
    blocked.originX = this.view.originX;
    blocked.originY = this.view.originY;
    return blocked;
  }

  /** The map for bodies of a radius: only cells where they have room, so that they may move as if they were small. */
  private viewFor(layers: number, radius: number): GridView {
    return this.viewForRings(layers, this.ringsOf(radius));
  }

  /** The map for bodies needing `rings` clear cells around the occupied cell in every direction. */
  private viewForRings(layers: number, rings: number): GridView {
    if (!Number.isInteger(rings) || rings < 0) {
      throw new Error(
        `[navigation] flowField radiusCells must be a non-negative integer, got ${String(rings)}`,
      );
    }
    if (rings === 0) return this.view;
    const normalizedLayers = this.areas.effectiveLayers(layers);
    if (normalizedLayers === 0 || 2 * rings + 1 > Math.min(this.view.cols, this.view.rows)) {
      return this.allBlockedView();
    }
    const costs = this.areas.costsFor(normalizedLayers);
    let anyPassable = false;
    for (let i = 0; i < costs.length; i++) {
      if ((costs[i] as number) > 0) {
        anyPassable = true;
        break;
      }
    }
    if (!anyPassable) return this.allBlockedView();

    const found = this.shrunken.find(
      (s) => s.map === this.maps && s.rings === rings && s.layers === normalizedLayers,
    );
    if (found !== undefined) {
      found.lastUsed = ++this.shrunkenUses;
      return found.view;
    }

    const maxCached = Math.max(8, this.maxFlowFields + SPARE_FIELDS);
    if (this.shrunken.length >= maxCached) {
      let evictIndex = 0;
      for (let i = 1; i < this.shrunken.length; i++) {
        if (
          (this.shrunken[i] as Shrunken).lastUsed < (this.shrunken[evictIndex] as Shrunken).lastUsed
        ) {
          evictIndex = i;
        }
      }
      const [evicted] = this.shrunken.splice(evictIndex, 1);
      if (evicted) {
        for (let i = this.gates.length - 1; i >= 0; i--) {
          if (this.gates[i]?.view === evicted.view) this.gates.splice(i, 1);
        }
      }
    }

    const view = new GridView(this.grid.cells.length);
    view.shrink(this.view, rings, costs);
    this.shrunken.push({
      view,
      rings,
      layers: normalizedLayers,
      map: this.maps,
      lastUsed: ++this.shrunkenUses,
    });
    return view;
  }

  /** Gates of a large map on which all open ground costs the same; its cost. */
  private gatesFor(
    view: GridView,
    layers: number,
    floor: number,
  ): { gates: GridGates; cost: number } | undefined {
    if (view.cols * view.rows < LARGE) return undefined;
    const costs = this.areas.costsFor(layers);
    let cost = 0;
    // A view for wide bodies has no areas that the map does not have.
    for (let area = 0; area < MAX_AREAS; area++) {
      const own = costs[area] as number;
      if (!this.view.present[area] || !(own > 0)) continue;
      // One gate stands for several cells, which would lead through mud or around it for the wrong reasons.
      if (cost > 0 && own !== cost) return undefined;
      cost = own;
    }
    let found = this.gates.find(
      (g) => g.view === view && g.layers === layers && g.gates.floor === floor,
    );
    if (found === undefined) {
      found = { view, layers, gates: new GridGates(view, floor) };
      this.gates.push(found);
    }
    found.gates.follow(this.maps, costs);
    return { gates: found.gates, cost };
  }

  private connectLinks(): void {
    const { view, point } = this;
    const links: GridLink[] = [];
    for (const link of this.around.links) {
      if (!this.closestWithin(link.startX, link.startY, ~0, 0, link.snap, point, link.startFloor))
        continue;
      const { x: ax, y: ay } = point;
      if (!this.closestWithin(link.endX, link.endY, ~0, 0, link.snap, point, link.endFloor))
        continue;
      const { x: bx, y: by } = point;
      const a = view.cellAt(ax, ay, link.startFloor);
      const b = view.cellAt(bx, by, link.endFloor);
      const length = detHypot(bx - ax, by - ay);
      const cost = link.enterCost + link.travelCost * length;
      const crossing = { link, length, cost, stepCost: view.stepCost(cost) };
      links.push({
        ...crossing,
        from: a,
        to: b,
        fromFloor: link.startFloor,
        toFloor: link.endFloor,
        fromX: ax,
        fromY: ay,
        toX: bx,
        toY: by,
      });
      if (!link.bidirectional) continue;
      links.push({
        ...crossing,
        from: b,
        to: a,
        fromFloor: link.endFloor,
        toFloor: link.startFloor,
        fromX: bx,
        fromY: by,
        toX: ax,
        toY: ay,
      });
    }
    view.setLinks(links);
  }

  regionAt(x: number, y: number, layers: number, radius: number, floor: number): number {
    const view = this.viewFor(layers, radius);
    const cell = view.cellAt(x, y, floor);
    if (cell < 0) return -1;
    const costs = this.areas.costsFor(layers);
    return (costs[view.cells[cell] as number] as number) > 0 ? cell : -1;
  }

  linksFor(layers: number, radius: number, maxCost = Infinity) {
    const view = this.viewFor(layers, radius);
    if (!view.links.length) return view.links;
    const steps = new GridSteps(view, this.areas.costsFor(layers), layers);
    return view.links.filter((l) => l.cost <= maxCost && steps.isOpen(l));
  }

  trace(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    floor: number,
    hit?: TraceHit,
  ): number {
    const view = this.viewFor(layers, radius);
    const rest = radius - this.reachOf(radius);
    return traceBody(view, this.areas.costsFor(layers), x0, y0, x1, y1, rest, floor, hit);
  }

  legCost(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    floor: number,
    hit?: TraceHit,
  ): number {
    const view = this.viewFor(layers, radius);
    return traceLine(view, this.areas.costsFor(layers), x0, y0, x1, y1, floor, hit);
  }

  slide(
    x: number,
    y: number,
    dx: number,
    dy: number,
    layers: number,
    radius: number,
    out: Vec2,
    floor: number,
  ): void {
    const view = this.viewFor(layers, radius);
    const costs = this.areas.costsFor(layers);
    slide(
      (ax, ay, bx, by, hit) => traceLine(view, costs, ax, ay, bx, by, floor, hit),
      x,
      y,
      dx,
      dy,
      out,
    );
  }

  closest(x: number, y: number, layers: number, radius: number, out: Vec2, floor: number): boolean {
    return this.closestWithin(x, y, layers, radius, Infinity, out, floor);
  }

  /** Looks at rings of cells around the position until the next ring cannot be closer. */
  private closestWithin(
    x: number,
    y: number,
    layers: number,
    radius: number,
    within: number,
    out: Vec2,
    floor: number,
  ): boolean {
    const view = this.viewFor(layers, radius);
    if (floor >= view.floors) return false;
    const { cols, rows, cellSize } = view;
    const costs = this.areas.costsFor(layers);
    const inside = view.cellAt(x, y, floor);
    if (inside >= 0 && (costs[view.cells[inside] as number] as number) > 0) {
      out.x = x;
      out.y = y;
      return true;
    }
    const col = v2.clamp(Math.floor((x - view.originX) / cellSize), 0, cols - 1);
    const row = v2.clamp(Math.floor((y - view.originY) / cellSize), 0, rows - 1);
    let best = -1;
    let bestD = within;
    for (let ring = 0; ring < Math.max(cols, rows); ring++) {
      if ((ring - 1) * cellSize > bestD) break;
      for (let r = row - ring; r <= row + ring; r++) {
        const edge = r === row - ring || r === row + ring;
        for (let c = col - ring; c <= col + ring; c += edge || ring === 0 ? 1 : 2 * ring) {
          if (c < 0 || r < 0 || c >= cols || r >= rows) continue;
          const cell = (floor * rows + r) * cols + c;
          if (!((costs[view.cells[cell] as number] as number) > 0)) continue;
          this.clampToCell(cell, x, y, radius, this.point);
          const d = detHypot(this.point.x - x, this.point.y - y);
          if (d > bestD || (d === bestD && best >= 0 && cell > best)) continue;
          best = cell;
          bestD = d;
        }
      }
    }
    if (best < 0) return false;
    this.clampToCell(best, x, y, radius, out);
    return true;
  }

  /** Closest point to (x, y) in a cell, for a body of `radius`. */
  private clampToCell(cell: number, x: number, y: number, radius: number, out: Vec2): void {
    const { view } = this;
    const rest = Math.max(0, radius - this.reachOf(radius));
    const half = Math.max(0, view.cellSize * (0.5 - INSET) - rest);
    const cx = view.centerX(cell);
    const cy = view.centerY(cell);
    out.x = v2.clamp(x, cx - half, cx + half);
    out.y = v2.clamp(y, cy - half, cy + half);
  }

  random(rng: DeterministicRng, layers: number, radius: number, out: Vec2, floor: number): boolean {
    const view = this.viewFor(layers, radius);
    const costs = this.areas.costsFor(layers);
    if (floor >= view.floors) return false;
    const start = floor * view.planeSize;
    const open = (cell: number) => (costs[view.cells[cell] as number] as number) > 0;
    let total = 0;
    for (let i = start; i < start + view.planeSize; i++) if (open(i)) total++;
    if (total === 0) return false;
    let pick = Math.floor(rng.nextFloat() * total);
    let cell = start;
    while (!open(cell) || pick-- > 0) cell++;
    const size = view.cellSize * (1 - 2 * INSET);
    out.x = view.centerX(cell) + (rng.nextFloat() - 0.5) * size;
    out.y = view.centerY(cell) + (rng.nextFloat() - 0.5) * size;
    return true;
  }

  search(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
  ): boolean {
    const search = this.beginSearch(x0, y0, x1, y1, options, out, this.queryWorkspace);
    return search.advance(Infinity) as boolean;
  }

  private workspace(key: object): GridSearch {
    let search = this.independent.get(key);
    if (!search) {
      search = new GridSearch(this.grid.cells.length);
      this.independent.set(key, search);
    }
    return search;
  }

  beginSearch(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
    workspace: object = this.agentWorkspace,
  ): PathSearch {
    const search = this.workspace(workspace);
    const { maps } = this;
    const generation = ++search.generation;
    const isLost = () => maps !== this.maps || generation !== search.generation;
    const work = { nodes: 0, most: 0 };
    const advance = this.plan(search, work, x0, y0, x1, y1, options, out);
    return {
      get nodes() {
        return work.nodes;
      },
      get lost() {
        return isLost();
      },
      advance(most) {
        if (most <= work.nodes) return undefined;
        work.most = most;
        return advance();
      },
    };
  }

  private plan(
    search: GridSearch,
    work: GridWork,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
  ): () => boolean | undefined {
    const { layers, radius, partial, floor, goalFloor } = options;
    // A gap in horizontal coordinates means nothing on another floor. For partial
    // travel, prove a route to the destination floor before pricing its prefix.
    const maxCost = partial && floor !== goalFloor ? Infinity : options.maxCost;
    const view = this.viewFor(layers, radius);
    const costs = this.areas.costsFor(layers);
    const start: GridPoint = { x: 0, y: 0, floor };
    const end: GridPoint = { x: 0, y: 0, floor: goalFloor };
    out.clear();
    if (!this.closest(x0, y0, layers, radius, start, floor)) return () => false;
    if (!this.closest(x1, y1, layers, radius, end, goalFloor)) return () => false;
    out.partial = end.x !== x1 || end.y !== y1;
    if (out.partial && !partial) return () => false;
    const paid = detHypot(start.x - x0, start.y - y0);
    if (paid > 0) out.push(start.x, start.y, paid, 0, floor);
    const rest = radius - this.reachOf(radius);
    const links = this.linksFor(layers, radius, maxCost);
    // Only a link we can reach on foot can start a chain.
    const crossings =
      (floor !== goalFloor || start.x !== end.x || start.y !== end.y) &&
      links.some(
        (l) =>
          l.fromFloor === floor &&
          (l.fromFloor !== l.toFloor || l.length > 0) &&
          paid + detHypot(l.fromX - start.x, l.fromY - start.y) + l.cost <= maxCost * (1 + 1e-9),
      );
    if (!crossings && floor !== goalFloor) return () => false;
    const direct = (from: GridPoint, to: GridPoint) =>
      from.floor === to.floor
        ? traceBody(view, costs, from.x, from.y, to.x, to.y, rest, from.floor)
        : Infinity;
    const legCost = (ax: number, ay: number, bx: number, by: number, level: number) =>
      traceLine(view, costs, ax, ay, bx, by, level);
    if (paid > maxCost) {
      if (partial) cutPath(out, x0, y0, maxCost, legCost);
      return () => partial;
    }
    // After an exhaustive failure, every reached endpoint belongs to one walking
    // component. Future crossings can skip the same failed walk from its other exits.
    const diameter = detHypot(view.cols, view.rows) * view.cellSize;
    const groups = new Map<number, { closest?: GridPoint }>();
    const rememberComponent = (closest?: GridPoint) => {
      const component = { closest };
      const record = (cell: number) => {
        if (search.cost(cell) < Infinity) groups.set(cell, component);
      };
      record(view.cellAt(start.x, start.y, floor));
      record(view.cellAt(end.x, end.y, goalFloor));
      for (const link of links) {
        record(link.from);
        record(link.to);
      }
      if (
        (!partial || closest) &&
        groups.get(view.cellAt(start.x, start.y, floor)) === component &&
        groups.get(view.cellAt(end.x, end.y, goalFloor)) !== component &&
        links.every((l) => groups.get(l.from) !== component || groups.get(l.to) === component)
      ) {
        work.minimumGap = closest ? detHypot(closest.x - end.x, closest.y - end.y) : Infinity;
      }
    };
    const walk = (
      from: GridPoint,
      to: GridPoint,
      budget: number,
      spent: number,
      allowPartial: boolean,
      path: PathBuffer,
    ) => {
      const limit = budget - spent;
      const source = view.cellAt(from.x, from.y, from.floor);
      const group = groups.get(source);
      if (group !== groups.get(view.cellAt(to.x, to.y, to.floor))) {
        if (!allowPartial) return () => false;
        if (group?.closest) {
          const point = group.closest;
          const line = direct(from, point);
          if (
            spent + line <= budget &&
            line <= detHypot(from.x - point.x, from.y - point.y) * (1 + 1e-9)
          ) {
            path.partial = true;
            path.push(point.x, point.y, line, 0, point.floor);
            return () => true;
          }
          // With a finite budget the best stopping point depends on the arrival.
          if (limit === Infinity) {
            path.partial = true;
            to = point;
          }
        }
      }
      const goal = view.cellAt(to.x, to.y, to.floor);
      if (!allowPartial && detHypot(from.x - to.x, from.y - to.y) > limit * (1 + 1e-9))
        return () => false;
      let clipped = false;
      // A full search of the starting component can settle every exit in it.
      // A crossing into another component only has its own remaining budget.
      const unlimited =
        limit === Infinity ||
        (crossings && budget + view.cellSize >= diameter && paid + direct(start, from) <= budget);
      const within = (cell: number) => {
        const x = view.centerX(cell);
        const y = view.centerY(cell);
        const distance = detHypot(from.x - x, from.y - y);
        // Smoothing can skip the centre. Allow a cell for each distance measured to it.
        const keep =
          distance <= limit + view.cellSize &&
          (allowPartial || distance + detHypot(to.x - x, to.y - y) <= limit + 2 * view.cellSize);
        clipped ||= !keep;
        return keep;
      };
      search.begin(view, source, {
        goal,
        costs,
        layers: 0,
        diagonals: "clear",
        within: unlimited ? undefined : within,
      });
      const byGates =
        options.maxCost < Infinity ? undefined : this.gatesFor(view, layers, from.floor);
      const advance = this.advancer(
        search,
        source,
        goal,
        unlimited ? byGates : undefined,
        allowPartial,
      );
      const before = work.nodes;
      return () => {
        const found = advance(work.most - before);
        work.nodes = before + search.nodes;
        if (found === undefined) return undefined;
        let cell = goal;
        if (!found) {
          let closest: GridPoint | undefined;
          if (allowPartial) {
            path.partial = true;
            cell = this.closestReached(search, to.x, to.y, radius, to.floor);
            closest = { ...to };
            this.clampToCell(cell, to.x, to.y, radius, closest);
          }
          if (crossings && !clipped && (!byGates || allowPartial)) rememberComponent(closest);
          if (!closest) return false;
          to = closest;
        }
        if (!allowPartial || maxCost === Infinity) {
          this.straighten(view, search, cell, from, to, costs, rest, path);
          return true;
        }

        // Reaching a farther cell can send the walk around a wall. Keep the near
        // side and the direct walk in contention even when an arrival gets cheaper.
        const offset = path.length;
        const candidate = new PathBuffer();
        const distance = detHypot(from.x - end.x, from.y - end.y);
        let closest = distance;
        let price = spent;
        const consider = () => {
          const cost = cutPath(candidate, from.x, from.y, budget, legCost, spent);
          const gap = detHypot(
            (candidate.x.at(-1) ?? from.x) - end.x,
            (candidate.y.at(-1) ?? from.y) - end.y,
          );
          if (gap > closest || (gap === closest && cost >= price)) return;
          closest = gap;
          price = cost;
          path.truncate(offset);
          for (let i = 0; i < candidate.length; i++)
            path.push(candidate.x[i]!, candidate.y[i]!, candidate.cost[i]!, 0, from.floor);
        };
        this.straighten(view, search, cell, from, to, costs, rest, candidate);
        consider();
        if (!candidate.partial) {
          if (path.length === offset && !path.partial) path.push(from.x, from.y, 0, 0, from.floor);
          return true;
        }
        path.partial = true;
        const line = direct(from, end);
        if (line < Infinity) {
          candidate.clear();
          candidate.push(end.x, end.y, line, 0, from.floor);
          consider();
        }
        if (closest <= distance - limit || closest === work.minimumGap) return true;
        const steps = (limit * COST_STRAIGHT) / view.cellSize;
        const span = Math.ceil(limit / view.cellSize) + 1;
        const col = source % view.cols;
        const row = Math.floor(source / view.cols) % view.rows;
        const point = { ...end };
        // Include the next step past the paid cell centres: the walk may stop inside it.
        for (let r = Math.max(0, row - span); r <= Math.min(view.rows - 1, row + span); r++) {
          for (let c = Math.max(0, col - span); c <= Math.min(view.cols - 1, col + span); c++) {
            const near = from.floor * view.planeSize + r * view.cols + c;
            if (near === cell || search.cost(near) === Infinity) continue;
            if (near !== source && search.cost(search.before(near)) > steps) continue;
            this.clampToCell(near, end.x, end.y, radius, point);
            if (detHypot(point.x - end.x, point.y - end.y) >= closest) continue;
            candidate.clear();
            this.straighten(view, search, near, from, point, costs, rest, candidate);
            consider();
          }
        }
        return true;
      };
    };
    if (!crossings) return walk(start, end, maxCost, paid, partial, out);
    const route = routeLinks(start, end, links, maxCost, partial, work, direct, legCost, walk, out);
    return () => {
      const step = route.next();
      if (!step.done) return undefined;
      if (step.value && options.maxCost < maxCost) cutPath(out, x0, y0, options.maxCost, legCost);
      return step.value;
    };
  }

  /**
   * Goes on with a search that has begun: with A* alone, or on large maps with a route over gates, and then A* in the
   * blocks along it. Where there is no way, A* looks at everything that can be reached.
   */
  private advancer(
    search: GridSearch,
    source: number,
    goal: number,
    byGates: { gates: GridGates; cost: number } | undefined,
    partial: boolean,
  ): (most: number) => boolean | undefined {
    if (byGates === undefined) return (most) => search.advance(most);
    const { gates, cost } = byGates;
    const tries = TRY + octile(this.view, source, goal) / COST_STRAIGHT;
    let stage: "try" | "gates" | "finish" = "try";
    return (most) => {
      if (stage === "try") {
        const found = search.advance(Math.min(most, tries));
        if (found !== undefined || search.nodes < tries) return found;
        search.restartByGates(source, gates);
        stage = "gates";
      }
      if (stage === "gates") {
        const found = search.advanceByGates(gates, cost, most);
        if (found === undefined || (!found && !partial)) return found;
        if (found) search.restartOnRoute(source, gates);
        else search.restart(source);
        stage = "finish";
      }
      return search.advance(most);
    };
  }

  /** Cell reached by the last search that is closest to a position; the cheaper one of equals. */
  private closestReached(
    search: GridSearch,
    x: number,
    y: number,
    radius: number,
    floor: number,
  ): number {
    const { view, point } = this;
    let best = -1;
    let bestD = Infinity;
    const base = floor * view.planeSize;
    for (let cell = base; cell < base + view.planeSize; cell++) {
      if (search.cost(cell) === Infinity) continue;
      this.clampToCell(cell, x, y, radius, point);
      const d = detHypot(point.x - x, point.y - y);
      if (d > bestD) continue;
      if (d === bestD && search.cost(cell) >= search.cost(best)) continue;
      best = cell;
      bestD = d;
    }
    return best;
  }

  private collectCells(search: GridSearch, to: number): void {
    this.cells.length = 0;
    for (let cell = to; cell !== -1; cell = search.before(cell)) this.cells.push(cell);
    this.cells.reverse();
  }

  /** Compare the smoothed grid walk with the direct segment, including its actual terrain costs. */
  private straighten(
    view: GridView,
    search: GridSearch,
    to: number,
    start: GridPoint,
    end: GridPoint,
    costs: Float64Array,
    radius: number,
    out: PathBuffer,
  ): void {
    const { x: x0, y: y0, floor } = start;
    const { x: x1, y: y1 } = end;
    const line = traceBody(view, costs, x0, y0, x1, y1, radius, floor);
    if (line <= detHypot(x1 - x0, y1 - y0) * (1 + 1e-9)) {
      out.push(x1, y1, line, 0, floor);
      return;
    }
    const offset = out.length;
    const paid = out.totalCost;
    this.collectCells(search, to);
    const { cells } = this;
    const path = new PathWriter(
      out,
      (ax, ay, bx, by) => traceBody(view, costs, ax, ay, bx, by, radius, floor),
      floor,
    );
    let x = x0;
    let y = y0;
    const walk = (nx: number, ny: number) => {
      path.walkTo(nx, ny, traceLine(view, costs, x, y, nx, ny, floor));
      x = nx;
      y = ny;
    };
    const walkTo = (nx: number, ny: number) => {
      // Only from centre to centre a wide body surely fits.
      if (view !== this.view && traceBody(view, costs, x, y, nx, ny, radius, floor) === Infinity) {
        for (const cell of [view.cellAt(x, y, floor), view.cellAt(nx, ny, floor)]) {
          walk(view.centerX(cell), view.centerY(cell));
        }
      }
      walk(nx, ny);
    };
    path.start(x0, y0);
    for (let i = 1; i < cells.length - 1; i++) {
      const cell = cells[i]!;
      walkTo(view.centerX(cell), view.centerY(cell));
    }
    walkTo(x1, y1);
    path.end();
    if (line < Infinity && paid + line < out.totalCost) {
      out.truncate(offset);
      out.push(x1, y1, line, 0, floor);
    }
  }

  findCellPath(
    from: number,
    to: number,
    layers: number,
    diagonals: GridDiagonals,
  ): number[] | null {
    const { view } = this;
    const count = view.cellCount;
    const isCell = (c: number) => Number.isInteger(c) && c >= 0 && c < count;
    const costs = this.areas.costsFor(layers);
    if (!isCell(from) || !isCell(to) || costs[view.cells[to] as number] === 0) return null;
    const search = this.workspace(this.queryWorkspace);
    search.begin(view, from, { goal: to, costs, layers, diagonals });
    if (search.advance(Infinity) !== true) return null;
    this.collectCells(search, to);
    return [...this.cells];
  }

  /** The way to one or more goal cells from everywhere, filtered by body clearance (`rings` cells around each occupied cell). */
  wholeField(goal: number | readonly number[], layers: number, rings = 0): FlowField | null {
    if (!Number.isInteger(rings) || rings < 0) {
      throw new Error(
        `[navigation] flowField radiusCells must be a non-negative integer, got ${String(rings)}`,
      );
    }
    const normalizedLayers = layers >>> 0;
    if (
      normalizedLayers === 0 ||
      (rings > 0 && 2 * rings + 1 > Math.min(this.view.cols, this.view.rows))
    ) {
      return null;
    }
    const view = this.viewForRings(normalizedLayers, rings);
    if (view === this.blockedView) return null;
    const costs = this.areas.costsFor(normalizedLayers);
    const goals = this.normalizeGoals(goal, view, costs);
    if (goals.length === 0) return null;
    const field = this.flowField(goals, normalizedLayers, rings, view, Infinity);
    const primary = goals[0] as number;
    if (field.next !== undefined && field.dist !== undefined) {
      return { goal: primary, goals: [...goals], next: field.next, dist: field.dist };
    }
    const { flow } = field;
    const count = view.cellCount;
    const next = new Int32Array(count).fill(-1);
    const to = { cell: -1, link: -1 };
    for (let cell = 0; cell < count; cell++) {
      if (flow.next(cell, to)) next[cell] = to.cell;
    }
    const dist = flow.dist.slice(0, count);
    field.next = next;
    field.dist = dist;
    return { goal: primary, goals: [...goals], next, dist };
  }

  /** Valid, walkable goal cells sorted ascending and deduplicated so result is independent of input order. */
  private normalizeGoals(
    goal: number | readonly number[],
    view: GridView,
    costs: Float64Array,
  ): number[] {
    const isOpen = (c: number) =>
      this.grid.isCell(c) && (costs[view.cells[c] as number] as number) > 0;
    if (typeof goal === "number") return isOpen(goal) ? [goal] : [];
    const valid: number[] = [];
    for (const c of goal) {
      if (isOpen(c)) valid.push(c);
    }
    if (valid.length <= 1) return valid;
    valid.sort((a, b) => a - b);
    let write = 1;
    for (let i = 1; i < valid.length; i++) {
      if (valid[i] !== valid[write - 1]) valid[write++] = valid[i] as number;
    }
    valid.length = write;
    return valid;
  }

  /** The field for goal cell(s) in a view, good for its first `limit` cells. Cached until the map changes. */
  private flowField(
    goals: readonly number[],
    layers: number,
    rings: number,
    view: GridView,
    limit: number,
  ): CachedField {
    const { fields } = this;
    const key = goals.length === 1 ? String(goals[0]) : goals.join(",");
    let field = fields.find((f) => f.key === key && f.layers === layers && f.rings === rings);
    const isNew = field === undefined;
    if (field === undefined && fields.length < this.maxFlowFields + SPARE_FIELDS) {
      const size = view.cellCount;
      const flow = new GridFlow(size);
      const cells = new Uint8Array(size);
      field = {
        key,
        goals,
        layers,
        rings,
        view,
        map: -1,
        cells,
        links: [],
        general: 0,
        flow,
        lastUsed: 0,
        next: undefined,
        dist: undefined,
      };
      fields.push(field);
    }
    field ??= fields.reduce((a, b) => (b.lastUsed < a.lastUsed ? b : a));
    if (isNew) {
      field.key = key;
      field.goals = goals;
      field.layers = layers;
      field.rings = rings;
      field.view = view;
      field.map = -1;
      field.next = undefined;
      field.dist = undefined;
    } else {
      field.view = view;
    }
    field.lastUsed = ++this.uses;
    const steps = () => new GridSteps(view, this.areas.costsFor(layers), layers);
    const kept = !isNew && (field.map === this.maps || this.update(field, steps(), limit));
    if (!kept || (limit < Infinity && !field.flow.ordered)) {
      field.flow.begin(goals, steps());
      field.next = undefined;
      field.dist = undefined;
    }
    if (field.map !== this.maps) {
      const count = view.cellCount;
      if (field.cells.length < count) field.cells = new Uint8Array(count);
      field.map = this.maps;
      field.next = undefined;
      field.dist = undefined;
      field.cells.set(view.cells.subarray(0, count));
      field.links = view.links;
      field.general = this.general;
    }
    if (limit === Infinity) field.flow.grow(Infinity);
    return field;
  }

  /** Brings a field that was computed on another map up to date, if that map is much the same. */
  private update(field: CachedField, steps: GridSteps, limit: number): boolean {
    const { goals, cells, links, flow } = field;
    const { view } = steps;
    if (field.general !== this.general || links.length !== view.links.length) return false;
    if (!links.every((l, i) => sameLink(l, view.links[i]))) return false;
    const changed: number[] = [];
    for (let i = 0, n = view.cellCount; i < n; i++) {
      if (cells[i] === view.cells[i]) continue;
      if (goals.includes(i) || changed.length === MAX_REPAIRS) return false;
      changed.push(i);
    }
    if (changed.length === 0) return true;
    return limit === Infinity && flow.whole && flow.repair(steps, changed, this.repairList);
  }

  flowKey({ x, y, floor, layers, radius }: FlowGoal): string | undefined {
    if (!this.isStandable(x, y, layers, radius, floor)) return undefined;
    return `${this.view.cellAt(x, y, floor)}:${layers}:${this.ringsOf(radius)}`;
  }

  /** Whether a body has room there. */
  private isStandable(
    x: number,
    y: number,
    layers: number,
    radius: number,
    floor: number,
  ): boolean {
    const { point } = this;
    if (this.regionAt(x, y, layers, radius, floor) < 0) return false;
    return this.closest(x, y, layers, radius, point, floor) && point.x === x && point.y === y;
  }

  private flowTo({ x, y, floor, layers, radius }: FlowGoal, limit: number): CachedField {
    const rings = this.ringsOf(radius);
    const normalizedLayers = layers >>> 0;
    const view = this.viewForRings(normalizedLayers, rings);
    return this.flowField([view.cellAt(x, y, floor)], normalizedLayers, rings, view, limit);
  }

  growFlow(goal: FlowGoal, limit: number): number {
    const { flow } = this.flowTo(goal, limit);
    flow.grow(limit);
    return flow.countUpTo(limit);
  }

  flowTarget(
    x: number,
    y: number,
    goal: FlowGoal,
    limit: number,
    out: FlowTarget,
    floor: number,
  ): FlowAnswer {
    const { flow, view, goals } = this.flowTo(goal, limit);
    const goalCell = goals[0] as number;
    const cell = view.cellAt(x, y, floor);
    out.nodes = flow.settle(cell, limit);
    out.whole = flow.isWhole(out.nodes);
    if (out.nodes === 0) return undefined;
    out.node = -1;
    out.link = 0;
    if (cell === goalCell) {
      out.x = goal.x;
      out.y = goal.y;
      return true;
    }
    const { step } = this;
    if (!flow.next(cell, step)) return null;
    if (step.link >= 0) {
      const l = view.links[step.link] as GridLink;
      out.x = l.fromX;
      out.y = l.fromY;
      out.link = l.link.entity;
      out.exitX = l.toX;
      out.exitY = l.toY;
      out.exitFloor = l.toFloor;
    } else {
      out.x = view.centerX(step.cell);
      out.y = view.centerY(step.cell);
    }
    return true;
  }
}
