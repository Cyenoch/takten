import { entitySlot, type EntityId } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { detCos, detHypot, detSin, type Rect } from "@takten/math";
import {
  BodyType,
  CharacterController2D,
  Collider2D,
  Frames,
  Physics2D,
  Physics2DSettings,
  RigidBody2D,
  ShapeKind,
  StaticGround2D,
  Velocity2D,
  bodyOf,
  frame,
  moveAndSlide,
} from "@takten/physics2d";
import { Transform2D } from "@takten/transform";

import { NAV_IDLE, NavAgent } from "./components";
import { NavigationInternals, type NavMover } from "./contract";
import type { NavMeshFeed, NavMeshSource } from "./mesh/source";
import { circleOutline } from "./surroundings";

export interface ColliderFeedOptions {
  /** Only colliders and static ground whose `layer` shares a bit with this. Default: all. */
  readonly mask?: number;
  /**
   * Return false to leave a collider out, or all static ground of an owner. It must depend on nothing but the World, and
   * give the same answer for an owner as long as it has ground.
   */
  readonly include?: (entity: EntityId) => boolean;
}

/** Colliders without a width block the way as a line this wide. */
const LINE_WIDTH = 1 / 16;

/**
 * Makes holes in the map where static `Collider2D`s and the shapes of `StaticGround2D` are:
 * `app.get(NavigationMesh).addFeed(colliderFeed(app))`, or the same with `NavigationGrid`, where they block every cell
 * they touch. Static ground is read again only where `changesSince` says it changed, also after a restore.
 * Sensors and one-way colliders do not count. Chains and loops have no inside in physics, so they only block the way
 * across their lines, from both sides: ground that a loop encloses stays, out of reach.
 */
export function colliderFeed(app: App, options: ColliderFeedOptions = {}): NavMeshFeed {
  const { mask = 0xffffffff, include = () => true } = options;
  const { world } = app;
  const query = world.query(Collider2D, Transform2D);
  const c = world.readColumns(Collider2D);
  const frames = new Frames(world);
  const at = frame();

  const isWall = (e: EntityId): boolean => {
    const slot = entitySlot(e);
    if (c.isSensor[slot] !== 0 || c.oneWay[slot] !== 0) return false;
    if (((c.layer[slot] as number) & mask) === 0) return false;
    const body = bodyOf(world, e);
    if (
      world.has(body, RigidBody2D) &&
      world.getField(body, RigidBody2D, "type") !== BodyType.Static
    ) {
      return false;
    }
    return include(e);
  };
  const walls = (): EntityId[] => {
    const out: EntityId[] = [];
    for (let i = 0, n = query.count(); i < n; i++) {
      const e = query.seek(i);
      if (isWall(e)) out.push(e);
    }
    return out;
  };
  const vertices = (slot: number): number[] => {
    const from = slot * Collider2D.schema.vertices.length;
    return Array.from(c.vertices.subarray(from, from + 2 * (c.vertexCount[slot] as number)));
  };

  /** Outlines relative to the collider's transform. */
  const outlines = (slot: number): number[][] => {
    const radius = c.radius[slot] as number;
    const w = c.halfWidth[slot] as number;
    const h = c.halfHeight[slot] as number;
    const v = vertices(slot);
    switch (c.shape[slot]) {
      case ShapeKind.Circle:
        return [circleOutline(0, 0, radius)];
      case ShapeKind.Box:
        return [[-w, -h, w, -h, w, h, -w, h]];
      case ShapeKind.Capsule:
        return thickLine(0, -h, 0, h, radius);
      case ShapeKind.Polygon:
        return [v];
      case ShapeKind.Segment:
        return lines(v, radius);
      case ShapeKind.Chain:
        return lines(v.slice(2, -2), 0);
      case ShapeKind.Loop:
        return lines([...v, ...v.slice(0, 2)], 0);
      default:
        throw new Error(`[navigation] unknown collider shape ${c.shape[slot]}`);
    }
  };

  /** Everything that the outlines of a collider depend on. */
  const describe = (e: EntityId, out: number[]) => {
    const slot = entitySlot(e);
    frames.of(e, at);
    out.push(e, at.x, at.y, at.rotation, c.shape[slot] as number, c.radius[slot] as number);
    out.push(c.halfWidth[slot] as number, c.halfHeight[slot] as number);
    out.push(c.offsetX[slot] as number, c.offsetY[slot] as number);
    if ((c.shape[slot] as number) >= ShapeKind.Polygon) out.push(...vertices(slot));
  };
  const holesOf = (e: EntityId): number[][] => {
    const slot = entitySlot(e);
    const ox = c.offsetX[slot] as number;
    const oy = c.offsetY[slot] as number;
    frames.of(e, at);
    const cos = detCos(at.rotation);
    const sin = detSin(at.rotation);
    return outlines(slot).map((outline) => {
      const hole: number[] = [];
      for (let i = 0; i < outline.length; i += 2) {
        const x = (outline[i] as number) + ox;
        const y = (outline[i + 1] as number) + oy;
        hole.push(at.x + cos * x - sin * y, at.y + sin * x + cos * y);
      }
      return hole;
    });
  };
  let pieces = new Map<EntityId, { readonly key: string; readonly source: NavMeshSource }>();
  const ground = groundFeed(app, mask, include);

  return {
    watch(out) {
      for (const e of walls()) describe(e, out);
      ground.watch(out);
    },
    read() {
      const next: typeof pieces = new Map();
      // By id: the order of a query may change when unrelated entities come and go.
      for (const e of walls().sort((a, b) => a - b)) {
        const numbers: number[] = [];
        describe(e, numbers);
        const key = numbers.join();
        const known = pieces.get(e);
        const piece =
          known?.key === key ? known : { key, source: { polygons: [], holes: holesOf(e) } };
        next.set(e, piece);
      }
      pieces = next;
      return [...next.values()].map((p) => p.source).concat(ground.read());
    },
  };
}

interface GroundPiece {
  /** Owner and outline: equal keys are equal holes. */
  readonly key: string;
  readonly box: Readonly<Rect>;
  readonly source: NavMeshSource;
}

const EVERYWHERE: Rect = {
  x: -Number.MAX_VALUE,
  y: -Number.MAX_VALUE,
  width: Infinity,
  height: Infinity,
};

/**
 * Static ground as holes, a piece per shape, sorted by key: the order depends on the ground alone, so an app that reads it
 * all has the same pieces in the same order as one that only reads where it changed.
 */
function groundFeed(
  app: App,
  layers: number,
  include: (owner: EntityId) => boolean,
): Pick<NavMeshFeed, "watch"> & { read(): NavMeshSource[] } {
  const ground = app.get(StaticGround2D);
  let pieces: GroundPiece[] = [];
  let sources: NavMeshSource[] = [];
  const byKey = new Map<string, GroundPiece>();
  /** -1 before the first read. */
  let version = -1;
  const rects: Rect[] = [];

  /** Of the shapes whose bounds overlap `box`, those that block: known pieces where they are the same. */
  const collect = (box: Rect, found: Map<string, GroundPiece>): void => {
    ground.eachOutline(
      box,
      (outline, closed, shape, owner) => {
        if (shape.isSensor || shape.oneWay || !include(owner)) return;
        const line = !closed || shape.shape === ShapeKind.Loop || outline.length < 6;
        const key = `${owner}:${closed ? 1 : 0}${line ? 1 : 0}:${outline.join()}`;
        if (found.has(key)) return;
        found.set(key, byKey.get(key) ?? groundPiece(key, outline, closed, line));
      },
      { layers },
    );
  };

  return {
    watch(out) {
      out.push(ground.version);
    },
    read() {
      if (version === ground.version) return sources;
      rects.length = 0;
      const whole = version < 0 || !ground.changesSince(version, rects);
      const found = new Map<string, GroundPiece>();
      if (whole) {
        collect(EVERYWHERE, found);
        pieces = [...found.values()].sort(compareKeys);
        byKey.clear();
      } else {
        const gone = new Set(pieces.filter((p) => rects.some((r) => overlaps(p.box, r))));
        for (const r of rects) collect(r, found);
        // What is found and was not looked at stays where it is.
        const came = [...found.values()].filter((p) => byKey.get(p.key) !== p || gone.has(p));
        for (const p of gone) byKey.delete(p.key);
        const stay = gone.size === 0 ? pieces : pieces.filter((p) => !gone.has(p));
        pieces = merge(stay, came.sort(compareKeys));
      }
      for (const p of found.values()) byKey.set(p.key, p);
      version = ground.version;
      sources = pieces.map((p) => p.source);
      return sources;
    },
  };
}

/** `line`: chains, loops and segments without a radius have no inside. */
function groundPiece(
  key: string,
  outline: readonly number[],
  closed: boolean,
  line: boolean,
): GroundPiece {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < outline.length; i += 2) {
    x0 = Math.min(x0, outline[i] as number);
    y0 = Math.min(y0, outline[i + 1] as number);
    x1 = Math.max(x1, outline[i] as number);
    y1 = Math.max(y1, outline[i + 1] as number);
  }
  const box = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  const loop = line && closed && outline.length >= 6;
  const points = loop ? [...outline, outline[0]!, outline[1]!] : outline;
  const holes = line ? lines(points, 0) : [outline];
  return { key, box, source: { polygons: [], holes } };
}

const compareKeys = (a: GroundPiece, b: GroundPiece) =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

const overlaps = (a: Readonly<Rect>, b: Readonly<Rect>): boolean =>
  a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;

/** Two lists sorted by key, without equal keys between them. */
function merge(a: readonly GroundPiece[], b: readonly GroundPiece[]): GroundPiece[] {
  const out: GroundPiece[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) out.push(compareKeys(a[i]!, b[j]!) < 0 ? a[i++]! : b[j++]!);
  return out.concat(a.slice(i), b.slice(j));
}

/**
 * Lets physics move every `NavAgent` with `moveTransform: false` that has a `CharacterController2D` (by `moveAndSlide`,
 * for movement from above: `upX` and `upY` 0) or a kinematic or dynamic `RigidBody2D` (by its `Velocity2D`).
 * Steering starts from the velocity the body has after collisions. `stopAgent` stops the body, which is then yours,
 * except while it gives way to one that is jammed next to it.
 */
export const navigationPhysics2d: Plugin = {
  name: "navigation.physics2d",
  requires: ["physics2d", "navigation"],
  build(b) {
    b.startup((app) => {
      app.get(NavigationInternals).mover = createMover(app);
    });
  },
};

function createMover(app: App): NavMover {
  const { world } = app;
  const physics = app.get(Physics2D);
  const settings = world.resource(Physics2DSettings);
  const agents = world.query(NavAgent, Transform2D);
  const [a] = agents.cursors;
  const driven: EntityId[] = [];

  const isBody = (e: EntityId) =>
    world.has(e, Velocity2D) &&
    world.has(e, RigidBody2D) &&
    world.getField(e, RigidBody2D, "type") !== BodyType.Static;

  const push = (e: EntityId, vx: number, vy: number) => {
    if (world.has(e, CharacterController2D)) {
      const { upX, upY } = world.get(e, CharacterController2D);
      if (upX !== 0 || upY !== 0) {
        throw new Error(
          `[navigation] agent ${e} walks on a map seen from above: set upX and upY of its CharacterController2D to 0`,
        );
      }
      world.set(e, CharacterController2D, { vx, vy });
      moveAndSlide(app, e);
    } else if (isBody(e)) {
      const v = world.get(e, Velocity2D);
      // Writing wakes a sleeping body.
      if (v.vx !== vx || v.vy !== vy) world.set(e, Velocity2D, { vx, vy });
    }
  };

  // The transform can retain the authored double on a stationary axis.
  // Test the displacement in the solver's coordinates on each substep.
  const stationary = (from: number, step: number) => {
    const position = Math.fround(from);
    return Math.fround(position + step) === position;
  };

  return {
    atPoint(e, x, y, tx, ty) {
      if (world.has(e, CharacterController2D)) {
        // moveAndSlide ignores motion this small.
        return (tx - x) ** 2 + (ty - y) ** 2 <= 1e-18;
      }
      if (!isBody(e)) return false;
      const dx = (tx - x) / settings.substeps;
      const dy = (ty - y) / settings.substeps;
      const stillX = stationary(x, dx);
      const stillY = stationary(y, dy);
      if (stillX && stillY) return true;
      if (world.getField(e, RigidBody2D, "type") !== BodyType.Dynamic) return false;
      // Dynamic bodies integrate about the centre of mass before writing back the origin.
      const center = physics.massOf(e);
      return (stillX || stationary(center.x, dx)) && (stillY || stationary(center.y, dy));
    },
    read() {
      for (let i = 0, n = agents.count(); i < n; i++) {
        const e = agents.seek(i);
        if (!a.driven || a.moveTransform || a.status === NAV_IDLE) continue;
        const from = world.has(e, CharacterController2D)
          ? world.get(e, CharacterController2D)
          : isBody(e)
            ? world.get(e, Velocity2D)
            : a;
        const { vx, vy } = from;
        a.vx = vx;
        a.vy = vy;
      }
    },
    drive() {
      driven.length = 0;
      for (let i = 0, n = agents.count(); i < n; i++) {
        const e = agents.seek(i);
        // An idle agent walks only to give way.
        const walks = !a.moveTransform && (a.status !== NAV_IDLE || a.vx !== 0 || a.vy !== 0);
        if (walks || a.driven) driven.push(e);
        a.driven = walks;
      }
      // Characters block each other, so who moves first matters.
      driven.sort((p, q) => p - q);
      for (const e of driven) {
        const { vx, vy, moveTransform } = world.get(e, NavAgent);
        if (moveTransform) continue;
        push(e, vx, vy);
      }
    },
  };
}

/** Holes along a line through points. */
function lines(points: readonly number[], radius: number): number[][] {
  const out: number[][] = [];
  for (let i = 0; i + 3 < points.length; i += 2) {
    const [ax, ay, bx, by] = points.slice(i, i + 4) as [number, number, number, number];
    out.push(...thickLine(ax, ay, bx, by, radius));
  }
  return out;
}

/** Everything within `radius` of a line; a thin one gets square ends, which overlap where two meet. */
function thickLine(ax: number, ay: number, bx: number, by: number, radius: number): number[][] {
  const r = Math.max(radius, LINE_WIDTH / 2);
  const length = detHypot(bx - ax, by - ay);
  const ux = length > 0 ? ((bx - ax) / length) * r : r;
  const uy = length > 0 ? ((by - ay) / length) * r : 0;
  const along = r > radius ? 1 : 0;
  const [x0, y0, x1, y1] = [ax - along * ux, ay - along * uy, bx + along * ux, by + along * uy];
  const side = [x0 + uy, y0 - ux, x1 + uy, y1 - ux, x1 - uy, y1 + ux, x0 - uy, y0 + ux];
  if (r > radius) return [side];
  return [side, circleOutline(ax, ay, r), circleOutline(bx, by, r)];
}
