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
  type PathBuffer,
  type PathSearch,
  type TraceHit,
} from "../contract";
import { InputWatch, PathWriter, slide } from "../derive";
import type { MeshShape } from "../mesh/bake";
import { Feeds, shapesOf, type NavMeshFeed } from "../mesh/source";
import { sameLink, type NavSurroundings } from "../surroundings";
import { OpenList } from "../openList";
import { GridFlow } from "./flow";
import { GridGates } from "./gates";
import type { NavGrid } from "./grid";
import { COST_STRAIGHT, GridSearch, octile, type GridDiagonals } from "./search";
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
  version = 0;
  general = 0;
  get built(): number {
    return this.gates.reduce((sum, { gates }) => sum + gates.built, 0);
  }
  readonly blocks = new MapBlocks();
  private readonly view: GridView;
  private blockedView: GridView | undefined;
  private readonly shrunken: Shrunken[] = [];
  private shrunkenUses = 0;
  /** By view and layers. */
  private readonly gates: { view: GridView; layers: number; gates: GridGates }[] = [];
  /** Counts the maps that `view` has held. */
  private maps = 0;
  /** For queries, and for agents, so that these do not disturb a search that is not finished. */
  private readonly querySearch: GridSearch;
  private readonly independent = new WeakMap<object, GridSearch>();
  private readonly agentSearch: GridSearch;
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
  ) {
    const size = grid.cells.length;
    this.view = new GridView(size);
    this.querySearch = new GridSearch(size);
    this.agentSearch = new GridSearch(size);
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
        out.push(grid.cols, grid.rows, grid.cellSize, grid.originX, grid.originY);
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
    if (this.shrunken.length > 0) {
      this.shrunken.length = 0;
      for (let i = this.gates.length - 1; i >= 0; i--) {
        if (this.gates[i]?.view !== view) this.gates.splice(i, 1);
      }
    }
    view.load(grid, [
      ...this.around.carved,
      ...this.holes.map((outline) => ({ area: AREA_BLOCKED, outline })),
    ]);
    this.connectLinks();
    this.maps++;
    view.count(this.blocks, (area) => (this.areas.layers(area) === 0 ? 0 : this.areas.cost(area)));
    this.version = this.blocks.version(this.general);
  }

  areaAt(x: number, y: number): number {
    const cell = this.view.cellAt(x, y);
    return cell < 0 ? AREA_BLOCKED : (this.view.cells[cell] as number);
  }

  squaresOf(block: number): Block[] {
    const { cols, rows, cells } = this.view;
    const side = blockCells(cols, rows);
    const col = block % BLOCKS_PER_SIDE;
    const row = Math.floor(block / BLOCKS_PER_SIDE);
    for (let r = row * side; r < Math.min(rows, (row + 1) * side); r++) {
      for (let c = col * side; c < Math.min(cols, (col + 1) * side); c++) {
        if (cells[r * cols + c] !== 0) return [{ col, row }];
      }
    }
    return [];
  }

  get leastCost(): number {
    return this.view.estimateScale;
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
  private gatesFor(view: GridView, layers: number): { gates: GridGates; cost: number } | undefined {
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
    let found = this.gates.find((g) => g.view === view && g.layers === layers);
    if (found === undefined) {
      found = { view, layers, gates: new GridGates(view) };
      this.gates.push(found);
    }
    found.gates.follow(this.maps, costs);
    return { gates: found.gates, cost };
  }

  private connectLinks(): void {
    const { view, point } = this;
    const links: GridLink[] = [];
    for (const link of this.around.links) {
      if (!this.closestWithin(link.startX, link.startY, ~0, 0, link.snap, point)) continue;
      const { x: ax, y: ay } = point;
      if (!this.closestWithin(link.endX, link.endY, ~0, 0, link.snap, point)) continue;
      const { x: bx, y: by } = point;
      const a = view.cellAt(ax, ay);
      const b = view.cellAt(bx, by);
      const cost = view.linkCost(link, detHypot(bx - ax, by - ay));
      links.push({ link, from: a, to: b, fromX: ax, fromY: ay, toX: bx, toY: by, cost });
      if (!link.bidirectional) continue;
      links.push({ link, from: b, to: a, fromX: bx, fromY: by, toX: ax, toY: ay, cost });
    }
    view.setLinks(links);
  }

  regionAt(x: number, y: number, layers: number, radius: number): number {
    const view = this.viewFor(layers, radius);
    const cell = view.cellAt(x, y);
    if (cell < 0) return -1;
    const costs = this.areas.costsFor(layers);
    return (costs[view.cells[cell] as number] as number) > 0 ? cell : -1;
  }

  trace(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    hit?: TraceHit,
  ): number {
    const view = this.viewFor(layers, radius);
    const rest = radius - this.reachOf(radius);
    return traceBody(view, this.areas.costsFor(layers), x0, y0, x1, y1, rest, hit);
  }

  legCost(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    hit?: TraceHit,
  ): number {
    const view = this.viewFor(layers, radius);
    return traceLine(view, this.areas.costsFor(layers), x0, y0, x1, y1, hit);
  }

  slide(
    x: number,
    y: number,
    dx: number,
    dy: number,
    layers: number,
    radius: number,
    out: Vec2,
  ): void {
    const view = this.viewFor(layers, radius);
    const costs = this.areas.costsFor(layers);
    slide((ax, ay, bx, by, hit) => traceLine(view, costs, ax, ay, bx, by, hit), x, y, dx, dy, out);
  }

  closest(x: number, y: number, layers: number, radius: number, out: Vec2): boolean {
    return this.closestWithin(x, y, layers, radius, Infinity, out);
  }

  /** Looks at rings of cells around the position until the next ring cannot be closer. */
  private closestWithin(
    x: number,
    y: number,
    layers: number,
    radius: number,
    within: number,
    out: Vec2,
  ): boolean {
    const view = this.viewFor(layers, radius);
    const { cols, rows, cellSize } = view;
    const costs = this.areas.costsFor(layers);
    const inside = view.cellAt(x, y);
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
          const cell = r * cols + c;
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

  random(rng: DeterministicRng, layers: number, radius: number, out: Vec2): boolean {
    const view = this.viewFor(layers, radius);
    const costs = this.areas.costsFor(layers);
    const count = view.cols * view.rows;
    const open = (cell: number) => (costs[view.cells[cell] as number] as number) > 0;
    let total = 0;
    for (let i = 0; i < count; i++) if (open(i)) total++;
    if (total === 0) return false;
    let pick = Math.floor(rng.nextFloat() * total);
    let cell = 0;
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
    const search = this.pathSearch(this.querySearch, x0, y0, x1, y1, options, out);
    return search.advance(Infinity) as boolean;
  }

  beginSearch(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
    workspace?: object,
  ): PathSearch {
    let search = workspace ? this.independent.get(workspace) : this.agentSearch;
    if (!search) {
      search = new GridSearch(this.grid.cells.length);
      this.independent.set(workspace!, search);
    }
    return this.pathSearch(search, x0, y0, x1, y1, options, out);
  }

  private pathSearch(
    search: GridSearch,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
  ): PathSearch {
    const { layers, radius, partial } = options;
    const view = this.viewFor(layers, radius);
    const { maps } = this;
    const generation = ++search.generation;
    const isLost = () => maps !== this.maps || generation !== search.generation;
    const none: PathSearch = {
      nodes: 0,
      get lost() {
        return isLost();
      },
      advance: () => false,
    };
    const start: Vec2 = { x: 0, y: 0 };
    const end: Vec2 = { x: 0, y: 0 };
    if (!this.closest(x0, y0, layers, radius, start)) return none;
    if (!this.closest(x1, y1, layers, radius, end)) return none;
    const isGoal = end.x === x1 && end.y === y1;
    if (!isGoal && !partial) return none;
    const costs = this.areas.costsFor(layers);
    const goal = view.cellAt(end.x, end.y);
    const maxCost = (options.maxCost * COST_STRAIGHT) / view.cellSize;
    const source = view.cellAt(start.x, start.y);
    const byGates = options.maxCost < Infinity ? undefined : this.gatesFor(view, layers);
    const advance = this.advancer(search, source, goal, byGates, partial);
    search.begin(view, source, {
      goal,
      costs,
      layers,
      diagonals: "clear",
      maxCost,
    });
    return {
      get nodes() {
        return search.nodes;
      },
      get lost() {
        return isLost();
      },
      advance: (most) => {
        const found = advance(most);
        if (found === undefined || (!found && !partial)) return found;
        out.clear();
        out.partial = !isGoal || !found;
        if (start.x !== x0 || start.y !== y0) {
          out.push(start.x, start.y, detHypot(start.x - x0, start.y - y0));
        }
        const to = found ? goal : this.closestReached(search, x1, y1, radius);
        if (!found) this.clampToCell(to, x1, y1, radius, end);
        this.collectCells(search, to);
        const rest = radius - this.reachOf(radius);
        this.straighten(view, search, start.x, start.y, end.x, end.y, costs, rest, out);
        return true;
      },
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
    const tries = TRY + octile(this.view.cols, source, goal) / COST_STRAIGHT;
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
  private closestReached(search: GridSearch, x: number, y: number, radius: number): number {
    const { view, point } = this;
    let best = -1;
    let bestD = Infinity;
    for (let cell = 0, n = view.cols * view.rows; cell < n; cell++) {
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

  /** Turns the cells of the last search into straight legs. */
  private straighten(
    view: GridView,
    search: GridSearch,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    costs: Float64Array,
    radius: number,
    out: PathBuffer,
  ): void {
    const { cells } = this;
    const path = new PathWriter(out, (ax, ay, bx, by) =>
      traceBody(view, costs, ax, ay, bx, by, radius),
    );
    let x = x0;
    let y = y0;
    const walk = (nx: number, ny: number) => {
      path.walkTo(nx, ny, traceLine(view, costs, x, y, nx, ny));
      x = nx;
      y = ny;
    };
    const walkTo = (nx: number, ny: number) => {
      // Only from centre to centre a wide body surely fits.
      if (view !== this.view && traceBody(view, costs, x, y, nx, ny, radius) === Infinity) {
        for (const cell of [view.cellAt(x, y), view.cellAt(nx, ny)]) {
          walk(view.centerX(cell), view.centerY(cell));
        }
      }
      walk(nx, ny);
    };
    const linkTo = (i: number) =>
      i < cells.length ? view.links[search.linkTo(cells[i] as number)] : undefined;
    path.start(x0, y0);
    for (let i = 1; i < cells.length; i++) {
      const cell = cells[i] as number;
      const link = linkTo(i);
      if (link !== undefined) {
        walkTo(link.fromX, link.fromY);
        const { enterCost, travelCost, entity } = link.link;
        const way = detHypot(link.toX - link.fromX, link.toY - link.fromY);
        path.cross(link.toX, link.toY, enterCost + travelCost * way, entity);
        x = link.toX;
        y = link.toY;
      } else if (i < cells.length - 1 && linkTo(i + 1) === undefined) {
        walkTo(view.centerX(cell), view.centerY(cell));
      }
    }
    walkTo(x1, y1);
    path.end();
  }

  findCellPath(
    from: number,
    to: number,
    layers: number,
    diagonals: GridDiagonals,
  ): number[] | null {
    const { view } = this;
    const count = view.cols * view.rows;
    const isCell = (c: number) => Number.isInteger(c) && c >= 0 && c < count;
    const costs = this.areas.costsFor(layers);
    if (!isCell(from) || !isCell(to) || costs[view.cells[to] as number] === 0) return null;
    const { querySearch: search } = this;
    search.begin(view, from, { goal: to, costs, layers, diagonals, maxCost: Infinity });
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
    const count = view.cols * view.rows;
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
      const size = view.cols * view.rows;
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
      const count = view.cols * view.rows;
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
    for (let i = 0, n = view.cols * view.rows; i < n; i++) {
      if (cells[i] === view.cells[i]) continue;
      if (goals.includes(i) || changed.length === MAX_REPAIRS) return false;
      changed.push(i);
    }
    if (changed.length === 0) return true;
    return limit === Infinity && flow.whole && flow.repair(steps, changed, this.repairList);
  }

  flowKey({ x, y, layers, radius }: FlowGoal): string | undefined {
    if (!this.isStandable(x, y, layers, radius)) return undefined;
    return `${this.view.cellAt(x, y)}:${layers}:${this.ringsOf(radius)}`;
  }

  /** Whether a body has room there. */
  private isStandable(x: number, y: number, layers: number, radius: number): boolean {
    const { point } = this;
    if (this.regionAt(x, y, layers, radius) < 0) return false;
    return this.closest(x, y, layers, radius, point) && point.x === x && point.y === y;
  }

  private flowTo({ x, y, layers, radius }: FlowGoal, limit: number): CachedField {
    const rings = this.ringsOf(radius);
    const normalizedLayers = layers >>> 0;
    const view = this.viewForRings(normalizedLayers, rings);
    return this.flowField([view.cellAt(x, y)], normalizedLayers, rings, view, limit);
  }

  growFlow(goal: FlowGoal, limit: number): number {
    const { flow } = this.flowTo(goal, limit);
    flow.grow(limit);
    return flow.countUpTo(limit);
  }

  flowTarget(x: number, y: number, goal: FlowGoal, limit: number, out: FlowTarget): FlowAnswer {
    const { flow, view, goals } = this.flowTo(goal, limit);
    const goalCell = goals[0] as number;
    const cell = view.cellAt(x, y);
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
    } else {
      out.x = view.centerX(step.cell);
      out.y = view.centerY(step.cell);
    }
    return true;
  }
}
