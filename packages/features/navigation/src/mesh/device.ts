import type { DeterministicRng } from "@takten/ecs";
import { detHypot, xxHash32Words, type Vec2 } from "@takten/math";

import { MAX_AREAS, type NavAreas } from "../areas";
import { MapBlocks, type Block } from "../blocks";
import {
  SPARE_FIELDS,
  type FlowAnswer,
  type FlowGoal,
  type FlowTarget,
  type KeyedGoal,
  type NavPathOptions,
  type NavigationDevice,
  type PathBuffer,
  type PathSearch,
  type TraceHit,
} from "../contract";
import { InputWatch, slide } from "../derive";
import { sameLink, type NavSurroundings } from "../surroundings";
import { prepareShape, reachOf, type MeshShape, type Trapezoid } from "./bake";
import { BakedRegions, type RegionPlace } from "./bakes";
import { FlowField, flowSource } from "./flow";
import { Ground, pieceOf, type Piece } from "./ground";
import { MeshMap, boxOf, colOf, rowOf, type MeshLink } from "./map";
import { sizeOf, type BakedRegion } from "./region";
import { MeshSearch } from "./search";
import { Feeds, shapesOf, type NavMeshFeed, type NavMeshSource } from "./source";

/** The map for one body radius. */
interface Level {
  readonly radius: number;
  readonly map: MeshMap;
  readonly search: MeshSearch;
  independent: WeakMap<object, MeshSearch>;
  readonly fields: FlowField[];
  /** Regions that have to be baked again. */
  readonly dirty: Set<number>;
}

export interface MeshDeviceOptions {
  readonly radii: readonly number[];
  readonly spacing: number;
  readonly regionSize: number;
  readonly maxFlowFields: number;
}

export class MeshDevice implements NavigationDevice {
  readonly floors = 1;
  version = 0;
  general = 0;
  readonly blocks = new MapBlocks();
  private readonly levels: readonly Level[];
  private readonly ground: Ground;
  private readonly regions = new BakedRegions();
  private readonly feeds = new Feeds<Piece>();
  private suspect = true;
  private changed = false;
  private readonly areaWatch = new InputWatch();
  private readonly aroundWatch = new InputWatch();
  private readonly shapeHashes = new WeakMap<MeshShape, number>();
  /** Pieces that come as numbers, by their numbers. */
  private valued = new Map<string, Piece>();
  private uses = 0;
  /** How many regions `prepare` has done since the map changed, by layers. */
  private readonly prepared = new Map<number, number>();
  private readonly point: Vec2 = { x: 0, y: 0 };

  constructor(
    private readonly readShapes: () => MeshShape[],
    private readonly areas: NavAreas,
    private readonly around: NavSurroundings,
    private readonly options: MeshDeviceOptions,
  ) {
    const { radii, spacing, regionSize } = options;
    this.blocks.size = regionSize;
    this.ground = new Ground(regionSize, reachOf(Math.max(...radii)));
    this.levels = radii.map((radius) => {
      const map = new MeshMap(regionSize, spacing);
      return {
        radius,
        map,
        search: new MeshSearch(map),
        independent: new WeakMap(),
        fields: [],
        dirty: new Set(),
      };
    });
  }

  addFeed(feed: NavMeshFeed): void {
    this.feeds.add(feed);
    this.suspect = true;
  }

  invalidate(): void {
    this.suspect = true;
  }

  refresh(): void {
    this.update(Infinity);
  }

  prepare(regions: number, layers: number): number {
    let left = 2 * this.update(regions);
    if (left > 0) {
      // Every region counts twice: for baking, and for what paths need.
      for (const { map } of this.levels) left += map.regionCount;
      return left;
    }
    const done = this.prepared.get(layers) ?? 0;
    const all = this.levels.flatMap(({ map, search }) =>
      map.sorted().map((region) => ({ region, search })),
    );
    const costs = this.areas.costsFor(layers);
    const end = Math.min(all.length, done + regions);
    for (const { region, search } of all.slice(done, end)) search.prepare(region, costs, layers);
    this.prepared.set(layers, end);
    return all.length - end;
  }

  /** Bakes up to this many of the regions that changed; returns how many are left. */
  private update(regions: number): number {
    if (this.feeds.changed()) this.suspect = true;
    if (this.aroundWatch.changed((out) => this.around.collect(out))) {
      this.suspect = true;
      this.changed = true;
    }
    if (this.suspect) {
      // It may throw; the next query then tries again.
      const pieces = this.readPieces();
      if (this.areaWatch.changed((out) => this.areas.collect(out))) this.areasChanged();
      const changed = this.ground.update(pieces);
      if (changed.size) this.recordShapes(pieces);
      for (const piece of changed) {
        for (const { radius, dirty } of this.levels) {
          this.ground.eachRegion(piece, reachOf(radius), (key) => void dirty.add(key));
        }
      }
      this.suspect = false;
    }
    let left = 0;
    for (const level of this.levels) {
      if (level.dirty.size > 0) regions -= this.bakeRegions(level, regions);
      left += level.dirty.size;
    }
    // What a search that is not finished knows is about the map as it was, even if that comes back.
    if (this.changed)
      for (const level of this.levels) {
        level.search.run++;
        level.independent = new WeakMap();
      }
    if (left > 0 || !this.changed) return left;
    for (const level of this.levels) this.connectLinks(level);
    this.changed = false;
    this.prepared.clear();
    this.version = this.blocks.version(this.general);
    return 0;
  }

  private readPieces(): Piece[] {
    const valued = new Map<string, Piece>();
    const byValue = (shapes: readonly MeshShape[], prefix: string): Piece[] => {
      const pieces = new Set<Piece>();
      for (const shape of shapes) {
        const key = `${prefix}${shape.area}:${shape.outlines.map((o) => o.join()).join(";")}`;
        const piece = this.valued.get(key) ?? valued.get(key) ?? pieceOf([prepareShape(shape)]);
        valued.set(key, piece);
        // Of equal shapes, only the last one counts.
        pieces.delete(piece);
        pieces.add(piece);
      }
      return [...pieces];
    };
    const own = byValue(this.readShapes(), "");
    const fed = this.feeds.read((source, where) => {
      const shapes = shapesOf(source, where).map(prepareShape);
      return pieceOf(shapes);
    });
    const changes = this.around.carved
      .filter((o) => o.floor === 0)
      .map(({ area, outline }) => ({
        area: area === 0 ? 0 : -area,
        outlines: [outline],
      }));
    const carved = byValue(changes, "carved ");
    this.valued = valued;
    return own.concat(fed, carved);
  }

  private areasChanged(): void {
    this.changed = true;
    this.general = this.areaWatch.hash(0);
    for (const level of this.levels) level.fields.length = 0;
  }

  /** A smaller mesh can still have a new passage. Remember which cuts could have disappeared. */
  private recordShapes(pieces: readonly Piece[]): void {
    this.blocks.resetShapes();
    for (const { shapes } of pieces) {
      for (const shape of shapes) {
        let hash = this.shapeHashes.get(shape);
        if (hash === undefined) {
          hash = shape.area;
          for (const outline of shape.outlines)
            hash = xxHash32Words(new Uint32Array(Float64Array.from(outline).buffer), hash);
          this.shapeHashes.set(shape, hash);
        }
        this.blocks.addShape(hash, shape.area === 0);
      }
    }
  }

  private count({ radius }: Level, key: number, baked: BakedRegion | undefined, sign: 1 | -1) {
    if (baked === undefined) return;
    const col = colOf(key);
    const row = rowOf(key);
    const hash = xxHash32Words(Uint32Array.of(baked.hash, col, row), radius * 256);
    this.blocks.add(MapBlocks.at(col, row), hash, sign);
  }

  private placeOf(ground: Ground, key: number, radius: number): RegionPlace {
    return { ground, key, radius, box: boxOf(key, this.options.regionSize) };
  }

  /** All regions of some ground that may have cells, for every radius. */
  private *places(ground: Ground): Generator<RegionPlace> {
    for (const { radius } of this.levels) {
      for (const key of ground.regions()) yield this.placeOf(ground, key, radius);
    }
  }

  saveBaked(): string {
    this.refresh();
    return this.regions.save(this.places(this.ground));
  }

  loadBaked(text: string): void {
    this.regions.load(text);
  }

  bakeAhead(sources: readonly NavMeshSource[]): (regions: number) => number {
    const { radii, regionSize } = this.options;
    const ground = new Ground(regionSize, reachOf(Math.max(...radii)));
    ground.update(sources.map((s, i) => pieceOf(shapesOf(s, `source ${i}: `).map(prepareShape))));
    const left = [...this.places(ground)];
    return (regions) => {
      for (const place of left.splice(0, regions)) this.regions.get(place);
      return left.length;
    };
  }

  private bakeRegions(level: Level, most: number): number {
    const { map, dirty, radius, fields } = level;
    const baked = new Map<number, BakedRegion | undefined>();
    for (const key of dirty) {
      if (baked.size >= most) break;
      baked.set(key, this.regions.get(this.placeOf(this.ground, key, radius)));
    }
    const before = [...baked.keys()].map((key) => ({ key, region: map.regionWith(key)?.baked }));
    const slots = new Map([...baked.keys()].map((key) => [key, map.regionWith(key)?.slot]));
    const stale = map.update(baked);
    for (const key of baked.keys()) dirty.delete(key);
    if (stale.size === 0) return baked.size;
    this.changed = true;
    for (const { key, region } of before) {
      const now = map.regionWith(key)?.baked;
      if (now === region) continue;
      this.count(level, key, region, -1);
      this.count(level, key, now, 1);
    }
    const touched = [...stale].map((key) => slots.get(key) ?? map.regionWith(key)?.slot ?? -1);
    const kept = fields.filter((f) => !touched.some((slot) => f.sees(slot)));
    fields.splice(0, fields.length, ...kept);
    return baked.size;
  }

  private connectLinks(level: Level): void {
    const { map, search, fields } = level;
    const { point } = this;
    const links: MeshLink[] = [];
    const open = (cell: number) => map.cellOf(cell).area !== 0;
    for (const link of this.around.links) {
      if (link.startFloor || link.endFloor) continue;
      const a = map.closest(link.startX, link.startY, link.snap, open, point);
      const { x: ax, y: ay } = point;
      const b = map.closest(link.endX, link.endY, link.snap, open, point);
      const { x: bx, y: by } = point;
      if (a < 0 || b < 0) continue;
      const cost = link.enterCost + link.travelCost * detHypot(bx - ax, by - ay);
      links.push({
        link,
        fromFloor: 0,
        toFloor: 0,
        from: a,
        to: b,
        fromX: ax,
        fromY: ay,
        toX: bx,
        toY: by,
        cost,
      });
      if (!link.bidirectional) continue;
      links.push({
        link,
        fromFloor: 0,
        toFloor: 0,
        from: b,
        to: a,
        fromX: bx,
        fromY: by,
        toX: ax,
        toY: ay,
        cost,
      });
    }
    if (links.length === map.links.length && links.every((l, i) => sameLink(l, map.links[i]))) {
      return;
    }
    for (const l of map.links) this.blocks.addLink(l, level.radius, -1);
    map.setLinks(links);
    for (const l of map.links) this.blocks.addLink(l, level.radius, 1);
    search.linksChanged();
    fields.length = 0;
  }

  squaresOf(block: number): Block[] {
    const found = new Map<number, Block>();
    for (const { map } of this.levels) {
      for (const { key } of map.regionsIn(block)) {
        found.set(key, { col: colOf(key), row: rowOf(key) });
      }
    }
    return [...found.values()];
  }

  get leastCost(): number {
    return Math.min(...this.levels.map((l) => l.map.estimateScale));
  }

  get built(): number {
    let sum = this.regions.baked;
    for (const { search } of this.levels) sum += search.built;
    return sum;
  }

  areaAt(x: number, y: number, radius: number): number {
    const { map } = this.level(radius);
    const cell = map.cellAt(x, y, ANY_AREA);
    return cell < 0 ? 0 : map.cellOf(cell).area;
  }

  /** The smallest baked radius that fits a body. */
  private level(radius: number): Level {
    const level = this.levels.find((l) => l.radius >= radius);
    if (level === undefined) {
      throw new Error(
        `[navigation] a body of radius ${radius} is larger than every baked radius (${this.options.radii.join(", ")}); add it to meshNavigation({ agentRadii })`,
      );
    }
    return level;
  }

  cellsFor(radius: number): Trapezoid[] {
    return this.level(radius)
      .map.sorted()
      .flatMap((r) => r.baked.cells);
  }

  regionAt(x: number, y: number, layers: number, radius: number): number {
    const { map } = this.level(radius);
    return map.rank(map.cellAt(x, y, this.areas.costsFor(layers)));
  }

  linksFor(layers: number, radius: number) {
    const { map } = this.level(radius);
    const costs = this.areas.costsFor(layers);
    return map.links.filter(
      (l) =>
        (l.link.layers & layers) !== 0 && map.cost(l.from, costs) > 0 && map.cost(l.to, costs) > 0,
    );
  }

  trace(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    layers: number,
    radius: number,
    _floor: number,
    hit?: TraceHit,
  ): number {
    return this.level(radius).map.trace(this.areas.costsFor(layers), x0, y0, x1, y1, hit);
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
    return this.trace(x0, y0, x1, y1, layers, radius, floor, hit);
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
    const { map } = this.level(radius);
    const costs = this.areas.costsFor(layers);
    slide((ax, ay, bx, by, hit) => map.trace(costs, ax, ay, bx, by, hit), x, y, dx, dy, out);
  }

  closest(x: number, y: number, layers: number, radius: number, out: Vec2): boolean {
    return this.closestCell(this.level(radius).map, x, y, layers, out) >= 0;
  }

  private closestCell(map: MeshMap, x: number, y: number, layers: number, out: Vec2): number {
    const costs = this.areas.costsFor(layers);
    const cell = map.cellAt(x, y, costs);
    if (cell >= 0) {
      out.x = x;
      out.y = y;
      return cell;
    }
    return map.closest(x, y, Infinity, (c) => map.cost(c, costs) > 0, out);
  }

  random(rng: DeterministicRng, layers: number, radius: number, out: Vec2): boolean {
    const costs = this.areas.costsFor(layers);
    const regions = this.level(radius).map.sorted();
    const walkable = (baked: BakedRegion): number => {
      let sum = 0;
      for (const [area, size] of baked.sizes) if ((costs[area] as number) > 0) sum += size;
      return sum;
    };
    let total = 0;
    for (const { baked } of regions) total += walkable(baked);
    if (!(total > 0)) return false;
    let pick = rng.nextFloat() * total;
    let chosen: BakedRegion | undefined;
    for (const { baked } of regions) {
      const size = walkable(baked);
      if (size <= 0) continue;
      chosen = baked;
      if (pick < size) break;
      pick -= size;
    }
    let cell: Trapezoid | undefined;
    for (const c of (chosen as BakedRegion).cells) {
      if (!((costs[c.area] as number) > 0)) continue;
      cell = c;
      pick -= sizeOf(c);
      if (pick < 0) break;
    }
    const c = cell as Trapezoid;
    // A point in the parallelogram made of the cell and its mirror image is folded back into the cell.
    const top = c.right0 - c.left0;
    const bottom = c.right1 - c.left1;
    let t = rng.nextFloat();
    let s = rng.nextFloat() * (top + bottom);
    if (s > top + (bottom - top) * t) {
      t = 1 - t;
      s = top + bottom - s;
    }
    out.x = c.left0 + (c.left1 - c.left0) * t + s;
    out.y = c.y0 + (c.y1 - c.y0) * t;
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
    return this.beginSearch(x0, y0, x1, y1, options, out, out).advance(Infinity) as boolean;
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
    const level = this.level(options.radius);
    const { independent } = level;
    let search = workspace ? independent.get(workspace) : level.search;
    if (!search) {
      search = new MeshSearch(level.map);
      independent.set(workspace!, search);
    }
    search.begin();
    const { run, work } = search;
    const steps = this.searchSteps(x0, y0, x1, y1, options, out, search);
    return {
      get nodes() {
        return work.nodes;
      },
      get lost() {
        return level.independent !== independent || search.run !== run;
      },
      advance(most) {
        if (most <= work.nodes) return undefined;
        work.most = most;
        const step = steps.next();
        return step.done ? step.value : undefined;
      },
    };
  }

  private *searchSteps(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    options: Required<NavPathOptions>,
    out: PathBuffer,
    search: MeshSearch,
  ): Generator<undefined, boolean> {
    const { layers, radius, partial, maxCost } = options;
    const point: Vec2 = { x: 0, y: 0 };
    const { map } = this.level(radius);
    out.clear();
    const start = this.closestCell(map, x0, y0, layers, point);
    if (start < 0) return false;
    if (point.x !== x0 || point.y !== y0) {
      out.push(point.x, point.y, detHypot(point.x - x0, point.y - y0));
      x0 = point.x;
      y0 = point.y;
    }
    let to = this.closestCell(map, x1, y1, layers, point);
    out.partial = point.x !== x1 || point.y !== y1;
    if (out.partial && !partial) return false;
    const run = { costs: this.areas.costsFor(layers), layers, maxCost };
    const from = [...new Set([start, ...map.cellsAt(x0, y0, run.costs)])];
    const closed = { cells: new Set<number>(), runs: new Set<number>() };
    while (!(yield* search.path(x0, y0, from, point.x, point.y, to, run, out))) {
      if (!partial) return false;
      out.partial = true;
      to = search.closestOther(x0, y0, from, x1, y1, to, run, closed, point);
      // The closest point may be beyond `maxCost`. The plugin cuts the path.
      run.maxCost = Infinity;
    }
    return true;
  }

  get maxFlowFields(): number {
    return this.options.maxFlowFields;
  }

  /** `blocks` counts the mesh of every radius. */
  reachOf(): number {
    return 0;
  }

  flowKey({ x, y, floor, layers, radius }: FlowGoal): string | undefined {
    if (floor !== 0) return undefined;
    const { map, radius: baked } = this.level(radius);
    const cell = map.cellAt(x, y, this.areas.costsFor(layers));
    if (cell < 0) return undefined;
    const { point } = this;
    flowSource(map, cell, x, y, point);
    return `${baked}:${map.rank(cell)}:${point.x}:${point.y}:${layers}`;
  }

  flowTarget(x: number, y: number, goal: KeyedGoal, limit: number, out: FlowTarget): FlowAnswer {
    const level = this.level(goal.radius);
    const cells = level.map.cellsAt(x, y, this.areas.costsFor(goal.layers));
    return this.flowField(level, goal).next(x, y, cells, goal.x, goal.y, limit, out);
  }

  private flowField(level: Level, goal: KeyedGoal): FlowField {
    const { fields, map } = level;
    const { key, layers } = goal;
    let field = fields.find((f) => f.key === key);
    if (field === undefined) {
      if (fields.length >= this.maxFlowFields + SPARE_FIELDS) {
        fields.sort((a, b) => b.lastUsed - a.lastUsed).pop();
      }
      const costs = this.areas.costsFor(layers);
      const cell = map.cellAt(goal.x, goal.y, costs);
      const { point } = this;
      flowSource(map, cell, goal.x, goal.y, point);
      const { x, y } = point;
      field = new FlowField(key, map, costs, layers, cell, x, y);
      fields.push(field);
    }
    field.lastUsed = ++this.uses;
    return field;
  }
}

/** Costs for who looks at all ground, whoever may walk there. */
const ANY_AREA = new Float64Array(MAX_AREAS).fill(1, 1);
