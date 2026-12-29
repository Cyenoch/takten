import {
  NULL_ENTITY,
  entitySlot,
  isNullEntity,
  type Cursor,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { easeVelocity } from "./velocity";
import { detHypot, type Vec2 } from "@takten/math";
import { Transform2D } from "@takten/transform";

import { Avoidance } from "./avoidance";
import {
  MAX_CORNERS,
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_IDLE,
  NAV_LINK,
  NAV_MOVING,
  NAV_UNREACHABLE,
  NavAgent,
  NavLink,
  NavLinkEntered,
  NavPathChanged,
  NavStatusChanged,
  NavWaypointReached,
} from "./components";
import {
  NavigationCache,
  NavigationInternals,
  type NavigationDevice,
  type FlowGoal,
  type FlowTarget,
  type PathBuffer,
  type SearchReason,
  type TraceHit,
} from "./contract";
import { AgentSearch, NavAgentSearch } from "./agentSearch";
import { MapChanges } from "./changes";
import { FIELD_DRIFT, FlowFields } from "./flowFields";

type AgentCursor = Cursor<(typeof NavAgent)["schema"]>;

/** Straight stretches an agent may walk in one step. */
const MAX_LEGS = 8;
/** A path is kept until the goal has moved this fraction of the way that is left. */
const GOAL_DRIFT = 0.1;
/** Steps that an agent waits for its flow field, before it looks for a path of its own. */
const PATIENCE = 30;
/** Agents look for shorter ways within this many steps after something has opened. */
const SPREAD = 10;
/** An agent that has arrived walks again when it is this many times `stopDistance` from the goal. */
const RESUME = 1.25;
/** Steps after which an agent looks again whether its way is clear, when nothing seems to have happened. */
const CHECK_EVERY = 8;

/** Work of the last step. */
export interface NavigationStats {
  /**
   * Nodes that path searches looked at, at most `searchBudget`. A mesh may need a few more to stop, and after a change of
   * the map, those of a search that was not finished are looked at again.
   */
  readonly nodes: number;
  /** Path searches that have ended. */
  readonly searches: number;
  /** Agents that wait for a path or a flow field, and the most steps one of them has waited for a path. */
  readonly waiting: number;
  readonly longestWait: number;
  /** Nodes by which flow fields have spread, at most about `flowBudget`, and fields that were started. */
  readonly flowNodes: number;
  readonly flowFields: number;
  // The rest is only to look at: it is not the same on every machine or after a rollback.
  /** Nodes that an unfinished search looked at again because a rollback lost what it knew. `nodes` has none of them. */
  readonly repeated: number;
  /** Regions of a mesh that were baked or prepared, or blocks of a large grid whose gates were computed. */
  readonly built: number;
}

interface Waiting {
  readonly agent: EntityId;
  readonly index: number;
  readonly since: number;
}

/** Moves every agent by one step. All state is in the Arena, so a step only depends on that. */
export function createSteering(
  app: App,
  budget: number,
  flowBudget: number,
  onStats: (stats: NavigationStats) => void,
): (dt: number) => void {
  const { world } = app;
  const internals = app.get(NavigationInternals);
  const { device, surroundings } = internals;
  const avoidance = new Avoidance(world, surroundings);
  const flows = new FlowFields(device, flowBudget, world);
  const searching = new AgentSearch(device, world.resource(NavAgentSearch), budget);
  const agents = world.query(NavAgent, Transform2D);
  const [a, t] = agents.cursors;
  const changes = new MapChanges(device, world);
  const queue: Waiting[] = [];
  /** Ids of the agents with their places in `agents`, sorted: who gets the nodes of a step does not depend on storage. */
  const byId = new Float64Array(world.maxEntities);
  let step = 0;
  let mapChanged = false;
  let searches = 0;
  /** The agent at hand does not know where to go yet. */
  let waits = false;
  let waiting = 0;
  /** Where to walk next; with a link, where it starts. */
  const aim: FlowTarget & { partial: boolean } = {
    x: 0,
    y: 0,
    link: 0,
    exitX: 0,
    exitY: 0,
    exitFloor: 0,
    partial: false,
    node: -1,
    nodes: 0,
    whole: false,
  };
  const point: Vec2 = { x: 0, y: 0 };
  const goal = { x: 0, y: 0, floor: 0, layers: 0, radius: 0 };

  const isDue = () => a.searchAt !== 0 && a.searchAt <= step;
  const searchBy = (e: EntityId, when: number, why: SearchReason) => {
    if (a.searchAt !== 0 && a.searchAt <= when) return;
    a.searchAt = when;
    internals.onSearch?.(e, why);
  };
  /** It has to search now. */
  const stale = (e: EntityId, why: SearchReason): true => {
    internals.onSearch?.(e, why);
    return true;
  };

  /** Searches if the step has nodes left for it. Otherwise the agent waits for its turn. */
  const search = (e: EntityId, x: number, y: number): boolean => {
    if (a.searchAt === 0 || a.searchAt > step) a.searchAt = step;
    if (!searching.hasNodes || !isNullEntity(searching.agent)) return false;
    searching.begin(e, x, y, a);
    return goOn(e);
  };

  /** Goes on with the search of an agent, which is the one at hand. False when it has to wait for the next step. */
  const goOn = (e: EntityId): boolean => {
    const { path } = searching;
    const { fromX, fromY, floor, toX, toY, goalFloor, layers, radius } = searching.current;
    const found = searching.advance();
    if (found === undefined) return false;
    searches++;
    a.pathNone = !found;
    a.pathPartial = found && path.partial;
    a.pathStart = device.regionAt(fromX, fromY, layers, radius, floor);
    a.pathGoalX = toX;
    a.pathGoalY = toY;
    a.pathGoalFloor = goalFloor;
    a.searchAt = 0;
    a.flowing = false;
    a.pathLayers = layers;
    a.pathRadius = radius;
    a.corner = 0;
    a.cornerCount = 0;
    if (!a.pathNone) storePath(a, path);
    world.events.alloc(NavPathChanged).agent = e;
    return true;
  };

  const forgetPath = () => {
    // Keep the departure of a crossing in progress, as flow agents do.
    if (!a.pathNone && !isNullEntity(a.link)) {
      a.endX = cornerX(a, a.corner - 2);
      a.endY = cornerY(a, a.corner - 2);
      a.endFloor = a.floor;
    }
    a.pathNone = true;
    a.pathStart = -1;
    a.flowing = false;
    a.corner = 0;
    a.cornerCount = 0;
  };

  const wayClosed = (e: EntityId) => {
    // The next search may have to wait. Stop following the invalid route immediately.
    forgetPath();
    searchBy(e, step, "way closed");
  };

  const sameBody = (layers = a.pathLayers, radius = a.pathRadius) =>
    layers === a.layers && radius === a.radius;

  /** After the map has changed: searches at once when the way is closed, and later when a shorter one may have opened. */
  const checkPath = (e: EntityId) => {
    const { goalX, goalY, layers, radius } = a;
    const later = step + 1 + (entitySlot(e) % SPREAD);
    const onLink = !isNullEntity(a.link);
    const startFloor = onLink ? a.linkFloor : a.floor;
    const opened = changes.openedFrom(startFloor, layers, radius);
    if (a.pathNone) {
      if (a.pathStart >= 0 && opened) searchBy(e, later, "maybe a shorter way");
      return;
    }
    const startX = onLink ? a.linkX : t.x;
    const startY = onLink ? a.linkY : t.y;
    let cost = 0;
    let length = 0;
    let links = 0;
    let touched = false;
    for (let pass = opened ? 1 : 0; pass < 2; pass++) {
      // Only agents whose path leads through a change look at its cost, unless something has opened.
      let x = startX;
      let y = startY;
      let floor = startFloor;
      for (let i = a.corner; i <= a.cornerCount; i++) {
        const nx = cornerX(a, i);
        const ny = cornerY(a, i);
        const nextFloor = cornerFloor(a, i);
        const link = linkTo(a, i);
        const crosses = isNullEntity(link)
          ? changes.crosses(x, y, nx, ny, radius, floor)
          : changes.crosses(x, y, x, y, radius, floor) ||
            changes.crosses(nx, ny, nx, ny, radius, nextFloor);
        touched ||= crosses;
        if (pass === 1) {
          if (isNullEntity(link)) {
            const leg = device.legCost(x, y, nx, ny, layers, radius, floor);
            if (crosses && leg === Infinity) return wayClosed(e);
            cost += leg;
            length += detHypot(nx - x, ny - y);
          } else {
            const current = crossing(device, a, link, x, y, floor, nx, ny, nextFloor);
            if (!current) return wayClosed(e);
            links += current.cost;
          }
        }
        x = nx;
        y = ny;
        floor = nextFloor;
      }
      if (!touched) break;
    }
    const dearer = touched && cost > length * (1 + 1e-6);
    const closer =
      opened &&
      (a.pathPartial ||
        changes.mayShorten(
          startX,
          startY,
          goalX,
          goalY,
          cost + links + a.pathLeft,
          layers,
          radius,
        ));
    if (dearer || closer) searchBy(e, later, dearer ? "way costs more" : "maybe a shorter way");
  };

  /** Agents that wait for a search get one, those that have waited longest first. */
  const serveQueue = () => {
    queue.length = 0;
    const last = searching.agent;
    let lastIndex = -1;
    for (let i = 0, n = agents.count(); i < n; i++) {
      const agent = agents.seek(i);
      if (!isDue() || a.status === NAV_IDLE || a.status === NAV_ARRIVED) continue;
      if (!isNullEntity(a.link)) continue;
      if (
        agent === last &&
        a.floor === searching.current.floor &&
        a.goalFloor === searching.current.goalFloor &&
        sameBody(searching.current.layers, searching.current.radius)
      )
        lastIndex = i;
      else queue.push({ agent, index: i, since: a.searchAt });
    }
    if (lastIndex >= 0) {
      agents.seek(lastIndex);
      if (!goOn(last)) return;
    } else if (!isNullEntity(last)) searching.drop();
    queue.sort((p, q) => p.since - q.since || p.agent - q.agent);
    for (const { agent, index } of queue) {
      agents.seek(index);
      const region = device.regionAt(t.x, t.y, a.layers, a.radius, a.floor);
      if (region >= 0 && !search(agent, t.x, t.y)) return;
    }
  };

  /** Its goal, if it may share a flow field. */
  const sharedGoal = (): FlowGoal | undefined => {
    if (a.mode !== NAV_FLOW) return undefined;
    goal.x = a.goalX;
    goal.y = a.goalY;
    goal.floor = a.goalFloor;
    goal.layers = a.layers;
    goal.radius = a.radius;
    return flows.goalOf(goal);
  };

  const isStale = (e: EntityId, x: number, y: number, region: number): boolean => {
    if ((!a.pathNone || a.pathStart >= 0) && !sameBody()) {
      forgetPath();
      return stale(e, "other layers or radius");
    }
    if (a.goalFloor !== a.pathGoalFloor || (!a.pathNone && a.floor !== cornerFloor(a, a.corner))) {
      forgetPath();
      return stale(e, "goal moved");
    }
    if (isDue()) return true;
    if (a.pathNone && a.pathStart !== region) {
      return stale(e, a.pathStart < 0 ? "new goal" : "new start without a path");
    }
    const moved = detHypot(a.goalX - a.pathGoalX, a.goalY - a.pathGoalY);
    if (moved === 0) return false;
    const distance = detHypot(a.goalX - x, a.goalY - y);
    if (!a.pathNone && !a.pathPartial && onLastLeg(a)) {
      const straight = device.legCost(x, y, a.goalX, a.goalY, a.layers, a.radius, a.floor);
      if (straight === Infinity) return stale(e, "goal moved");
      a.endX = a.goalX;
      a.endY = a.goalY;
      // Over normal ground nothing is shorter than a straight line.
      if (straight <= distance * (1 + 1e-9)) {
        a.pathGoalX = a.goalX;
        a.pathGoalY = a.goalY;
        return false;
      }
    }
    return moved > GOAL_DRIFT * distance && stale(e, "goal moved");
  };

  /** Skips corners that going straight makes needless, for example after a detour around someone. */
  const advance = (e: EntityId, x: number, y: number) => {
    const { layers, radius } = a;
    while (a.corner < a.cornerCount) {
      const i = a.corner;
      if (!isNullEntity(linkTo(a, i + 1))) return;
      const cx = cornerX(a, i);
      const cy = cornerY(a, i);
      if (x !== cx || y !== cy) {
        const nx = cornerX(a, i + 1);
        const ny = cornerY(a, i + 1);
        const direct = device.trace(x, y, nx, ny, layers, radius, a.floor);
        if (direct === Infinity) return;
        const around =
          device.legCost(x, y, cx, cy, layers, radius, a.floor) +
          device.legCost(cx, cy, nx, ny, layers, radius, a.floor);
        if (direct > around * (1 + 1e-9)) return;
      }
      a.corner = i + 1;
      const ev = world.events.alloc(NavWaypointReached);
      ev.agent = e;
      ev.x = cx;
      ev.y = cy;
      ev.floor = a.floor;
    }
  };

  /** Whether it goes on straight to the point it walked to in the last step: nothing has pushed it. */
  const isOnCourse = (x: number, y: number): boolean => {
    const dx = cornerX(a, a.corner) - x;
    const dy = cornerY(a, a.corner) - y;
    const { vx, vy } = a;
    return dx * vx + dy * vy > 0 && Math.abs(dx * vy - dy * vx) < 1e-6 * (dx * vx + dy * vy);
  };

  const aimAlongPath = (e: EntityId, x: number, y: number, region: number): boolean => {
    // The one whose search is not finished stands still, or its path would not start where it is.
    if (searching.agent === e) return false;
    const searched = isStale(e, x, y, region) && search(e, x, y);
    if (searching.agent === e) return false;
    if (a.pathNone) return false;
    // The map has not changed along its path, so its way is as clear as in the last step. Checked now and then anyway.
    const checks = searched || (step + entitySlot(e)) % CHECK_EVERY === 0 || !isOnCourse(x, y);
    if (checks) advance(e, x, y);
    const atCut = a.pathCut && a.corner === a.cornerCount && x === a.endX && y === a.endY;
    const tx = cornerX(a, a.corner);
    const ty = cornerY(a, a.corner);
    const { layers, radius } = a;
    // Something may have pushed the agent off its path.
    if (
      !searched &&
      (atCut || (checks && device.legCost(x, y, tx, ty, layers, radius, a.floor) === Infinity))
    ) {
      stale(e, atCut ? "end of the remembered path" : "pushed off the path");
      if (!search(e, x, y) || a.pathNone) return false;
      advance(e, x, y);
    }
    aim.x = cornerX(a, a.corner);
    aim.y = cornerY(a, a.corner);
    aim.partial = a.pathPartial;
    const link = linkTo(a, a.corner + 1);
    aim.link = link;
    aim.exitX = cornerX(a, a.corner + 1);
    aim.exitY = cornerY(a, a.corner + 1);
    aim.exitFloor = cornerFloor(a, a.corner + 1);
    return true;
  };

  /** Whether an agent that follows a flow field just goes on to the point it walked to in the last step. */
  const keepsFlow = (e: EntityId, x: number, y: number): boolean => {
    const { goalX, goalY, layers, radius, endX, endY } = a;
    if (!a.flowing || !sameBody() || a.goalFloor !== a.pathGoalFloor || a.endFloor !== a.floor)
      return false;
    if ((step + entitySlot(e)) % CHECK_EVERY === 0) return false;
    const moved = detHypot(goalX - a.pathGoalX, goalY - a.pathGoalY);
    if (moved > 0) {
      const distance = detHypot(goalX - x, goalY - y);
      if (moved > FIELD_DRIFT * distance) return false;
      if (a.floor === a.goalFloor && endX === a.pathGoalX && endY === a.pathGoalY) {
        // It sees the goal, and nothing is shorter than a straight line over normal ground.
        if (device.legCost(x, y, goalX, goalY, layers, radius, a.floor) > distance * (1 + 1e-9))
          return false;
        a.endX = a.pathGoalX = goalX;
        a.endY = a.pathGoalY = goalY;
        return true;
      }
    }
    if (mapChanged && changes.crosses(x, y, endX, endY, radius, a.floor)) return false;
    if (isOnCourse(x, y)) return true;
    // Pushed aside. Close to the point it may be past it.
    const left = detHypot(endX - x, endY - y);
    if (left <= CHECK_EVERY * a.speed * app.stepDt) return false;
    return device.legCost(x, y, endX, endY, layers, radius, a.floor) < Infinity;
  };

  /** Finds out where a field leads: null when there is no way, undefined when none has got here yet. */
  const aimByField = (shared: FlowGoal, x: number, y: number): FlowGoal | null | undefined => {
    aim.node = a.flowNode;
    const known = flows.next(shared, x, y, a.floor, false, aim);
    if (known !== undefined) return known;
    if (flows.seesStraight(x, y, a.floor, shared)) {
      aim.x = a.goalX;
      aim.y = a.goalY;
      aim.link = 0;
      aim.node = -1;
      return shared;
    }
    // With a path of its own, it can wait until a field gets to it by itself.
    return a.pathNone ? flows.next(shared, x, y, a.floor, true, aim) : undefined;
  };

  /** Finds out where to walk next from a spot on the map. False when there is no way, or it `waits`. */
  const aimAtGoal = (e: EntityId, x: number, y: number, region: number): boolean => {
    waits = false;
    const shared = sharedGoal();
    if (shared !== undefined) {
      if (keepsFlow(e, x, y)) {
        aim.x = a.endX;
        aim.y = a.endY;
        aim.link = 0;
        aim.partial = false;
        return true;
      }
      const to = aimByField(shared, x, y);
      if (to) {
        a.flowNode = aim.node;
        aim.partial = false;
        forgetPath();
        a.searchAt = 0;
        a.flowing = aim.link === 0;
        a.endX = aim.x;
        a.endY = aim.y;
        a.endFloor = a.floor;
        a.pathGoalX = to.x;
        a.pathGoalY = to.y;
        a.pathGoalFloor = to.floor;
        a.pathLayers = a.layers;
        a.pathRadius = a.radius;
        return true;
      }
      // A borrowed field may never reach this floor. Once an exact search
      // has answered, use its result until the start, goal or map changes.
      if (to === undefined && a.pathNone && a.pathStart < 0 && !isDue()) {
        if (a.searchAt === 0) a.searchAt = step + PATIENCE;
        const { endX, endY, layers, radius } = a;
        const goesOn =
          a.flowing &&
          a.goalFloor === a.pathGoalFloor &&
          a.floor === a.endFloor &&
          (x !== endX || y !== endY);
        if (goesOn && device.legCost(x, y, endX, endY, layers, radius, a.floor) < Infinity) {
          aim.x = endX;
          aim.y = endY;
          aim.link = 0;
          aim.partial = false;
          return true;
        }
        waits = true;
        return false;
      }
    }
    a.flowing = false;
    const found = aimAlongPath(e, x, y, region);
    waits = !found && isDue();
    return found;
  };

  const seesGoal = (x: number, y: number): boolean =>
    (x === a.goalX && y === a.goalY) ||
    device.trace(x, y, a.goalX, a.goalY, a.layers, 0, a.floor) < Infinity;

  const isGone = (link: EntityId) => !world.has(link, NavLink);

  const enterLink = (e: EntityId) => {
    const link = aim.link as EntityId;
    const { exitX, exitY } = aim;
    a.link = link;
    a.linkX = exitX;
    a.linkY = exitY;
    a.linkFloor = aim.exitFloor;
    a.linkManual = world.getField(link, NavLink, "manual");
    // On a path, the next point is the far end of the link.
    if (!a.pathNone) a.corner += 2;
    const ev = world.events.alloc(NavLinkEntered);
    ev.agent = e;
    ev.link = link;
    ev.x = exitX;
    ev.y = exitY;
    ev.floor = aim.exitFloor;
  };

  /**
   * Writes the velocity towards a point for an agent that does not change it at once, from the one it has. It walks past
   * a corner without slowing down, but has to hit the start of a link, and stops at its goal.
   */
  const ease = (dx: number, dy: number, exact: boolean, goal: boolean, dt: number) =>
    easeVelocity(a, dx, dy, exact, goal, dt, point);

  let steerX = 0;
  let steerY = 0;
  let steerLeft = 0;
  let steerDt = 0;
  const drift = (vx: number, vy: number) => {
    device.slide(steerX, steerY, vx * steerDt, vy * steerDt, a.layers, a.radius, point, a.floor);
    steerX = point.x;
    steerY = point.y;
  };
  const meetsWall = (vx: number, vy: number, hit: TraceHit): boolean =>
    device.legCost(
      steerX,
      steerY,
      steerX + vx * steerDt,
      steerY + vy * steerDt,
      a.layers,
      a.radius,
      a.floor,
      hit,
    ) === Infinity;
  // Rigid bodies report float32 positions. A controller can also stop within
  // its minimum displacement of 1e-9 world units.
  const atLanding = (x: number, y: number) => {
    if (a.moveTransform) return steerX === x && steerY === y;
    return (
      (steerX === Math.fround(x) || Math.abs(steerX - x) <= 1e-9) &&
      (steerY === Math.fround(y) || Math.abs(steerY - y) <= 1e-9)
    );
  };

  /** Walks straight towards a point; whether it gets there. */
  const walkTo = (tx: number, ty: number): boolean => {
    const d = detHypot(tx - steerX, ty - steerY);
    if (d <= steerLeft) {
      steerX = tx;
      steerY = ty;
      steerLeft -= d;
      // An external mover can be stopped by physics. Only its next transform
      // confirms that it reached the waypoint or crossed the link.
      return a.moveTransform || d === 0;
    }
    steerX += ((tx - steerX) / d) * steerLeft;
    steerY += ((ty - steerY) / d) * steerLeft;
    steerLeft = 0;
    return false;
  };

  const steer = (e: EntityId, dt: number) => {
    steerX = t.x;
    steerY = t.y;
    steerLeft = a.speed * dt;
    steerDt = dt;
    let status = NAV_MOVING;
    const eases = a.acceleration > 0 || a.turnRate > 0 || a.slowRadius > 0;

    if (!isNullEntity(a.link) && (mapChanged || !sameBody() || isGone(a.link))) {
      if (!activeCrossing(device, a)) {
        a.link = NULL_ENTITY;
        wayClosed(e);
      }
    }
    for (let leg = 0; leg < MAX_LEGS; leg++) {
      if (!isNullEntity(a.link)) {
        status = NAV_LINK;
        if (a.linkManual || (!atLanding(a.linkX, a.linkY) && !walkTo(a.linkX, a.linkY))) break;
        a.floor = a.linkFloor;
        a.link = NULL_ENTITY;
      }
      status = NAV_MOVING;
      const stop = a.status === NAV_ARRIVED ? a.stopDistance * RESUME : a.stopDistance;
      if (a.floor >= device.floors || a.goalFloor >= device.floors) {
        status = NAV_UNREACHABLE;
        break;
      }
      const near = a.floor === a.goalFloor && detHypot(a.goalX - steerX, a.goalY - steerY) <= stop;
      if (near && seesGoal(steerX, steerY)) {
        status = NAV_ARRIVED;
        a.searchAt = 0;
        // It stands still, but lets others through.
        if (leg > 0) break;
        point.x = 0;
        point.y = 0;
        if (a.acceleration > 0) ease(0, 0, true, true, dt);
        const { x: vx, y: vy } = point;
        if (avoidance.solve(e, vx, vy, a.speed, dt, meetsWall, point) || vx !== 0 || vy !== 0) {
          drift(point.x, point.y);
        }
        break;
      }
      const region = device.regionAt(steerX, steerY, a.layers, a.radius, a.floor);
      if (region < 0) {
        // Off the map: back to it the shortest way.
        if (!device.closest(steerX, steerY, a.layers, a.radius, point, a.floor)) {
          status = NAV_UNREACHABLE;
          break;
        }
        if (steerLeft <= 0 || !walkTo(point.x, point.y)) break;
        continue;
      }
      if (!aimAtGoal(e, steerX, steerY, region)) {
        // A discarded path has no start. Only a completed failure can still mean unreachable.
        if (!waits || (a.pathNone && a.pathStart >= 0 && a.status === NAV_UNREACHABLE))
          status = NAV_UNREACHABLE;
        if (waits && !isDue()) waiting++;
        break;
      }
      if (aim.partial) {
        status = NAV_UNREACHABLE;
        // A goal where nobody can walk, like a chest, is reached from beside it.
        const offMap = device.regionAt(a.goalX, a.goalY, a.layers, a.radius, a.goalFloor) < 0;
        if (near && offMap && onLastLeg(a)) {
          status = NAV_ARRIVED;
          break;
        }
      }
      if (aim.link !== 0 ? atLanding(aim.x, aim.y) : steerX === aim.x && steerY === aim.y) {
        if (aim.link !== 0) {
          // It waits for a search that knows about it.
          if (isGone(aim.link as EntityId)) break;
          enterLink(e);
        } else if (aim.partial && onLastLeg(a)) break;
        continue;
      }
      if (steerLeft <= 0) break;
      if (eases) {
        const dx = aim.x - steerX;
        const dy = aim.y - steerY;
        const atGoal = a.floor === a.goalFloor && aim.x === a.goalX && aim.y === a.goalY;
        ease(dx, dy, aim.link !== 0, atGoal || (aim.partial && onLastLeg(a)), dt);
        const { x: vx, y: vy } = point;
        const pushed = avoidance.solve(e, vx, vy, a.speed, dt, meetsWall, point);
        if (!pushed && detHypot(vx * dt - dx, vy * dt - dy) < 1e-9 * (1 + detHypot(dx, dy))) {
          steerX = aim.x;
          steerY = aim.y;
        } else {
          const wantedX = steerX + point.x * dt;
          const wantedY = steerY + point.y * dt;
          drift(point.x, point.y);
          // A wall it walks along the wrong way keeps it from turning round. It stops, and then turns where it stands.
          const blocked = detHypot(steerX - wantedX, steerY - wantedY) > 1e-6;
          if (!pushed && blocked && (steerX - t.x) * dx + (steerY - t.y) * dy < 0) {
            steerX = t.x;
            steerY = t.y;
          }
        }
        break;
      }
      if (leg === 0) {
        const d = detHypot(aim.x - steerX, aim.y - steerY);
        const pace = Math.min(a.speed, d / dt) / d;
        const vx = (aim.x - steerX) * pace;
        const vy = (aim.y - steerY) * pace;
        if (avoidance.solve(e, vx, vy, a.speed, dt, meetsWall, point)) {
          drift(point.x, point.y);
          break;
        }
      }
      if (!walkTo(aim.x, aim.y)) break;
    }
    a.vx = (steerX - t.x) / dt;
    a.vy = (steerY - t.y) / dt;
    if (a.moveTransform && (steerX !== t.x || steerY !== t.y)) {
      t.x = steerX;
      t.y = steerY;
    }
    if (a.status === status) return;
    a.status = status;
    const ev = world.events.alloc(NavStatusChanged);
    ev.agent = e;
    ev.status = status;
  };

  /** An idle agent steps aside for one that is jammed next to it, and stands again when it is not. */
  const giveWay = (e: EntityId, dt: number) => {
    steerX = t.x;
    steerY = t.y;
    steerDt = dt;
    if (avoidance.yields(e)) {
      if (avoidance.solve(e, 0, 0, a.speed, dt, meetsWall, point)) {
        device.slide(
          steerX,
          steerY,
          point.x * dt,
          point.y * dt,
          a.layers,
          a.radius,
          point,
          a.floor,
        );
        steerX = point.x;
        steerY = point.y;
      }
    }
    const vx = (steerX - t.x) / dt;
    const vy = (steerY - t.y) / dt;
    if (a.vx !== vx || a.vy !== vy) {
      a.vx = vx;
      a.vy = vy;
    }
    if (a.moveTransform && (steerX !== t.x || steerY !== t.y)) {
      t.x = steerX;
      t.y = steerY;
    }
  };

  return (dt) => {
    if (agents.count() === 0) return;
    device.refresh();
    step = app.stepIndex + 1;
    const builtBefore = device.built;
    searches = 0;
    waiting = 0;
    avoidance.begin();
    const n = agents.count();
    mapChanged = changes.look();
    if (mapChanged) {
      for (let i = 0; i < n; i++) {
        const e = agents.seek(i);
        if (a.status !== NAV_IDLE && a.status !== NAV_ARRIVED) checkPath(e);
        // When it walks again, what it knows may be wrong.
        else forgetPath();
      }
    }
    searching.beginStep(mapChanged);
    flows.begin(step, !mapChanged ? "no" : changes.little ? "little" : "much");
    for (let i = 0; i < n; i++) {
      const e = agents.seek(i);
      if (a.mode !== NAV_FLOW || a.status === NAV_IDLE) continue;
      goal.x = a.goalX;
      goal.y = a.goalY;
      goal.floor = a.goalFloor;
      goal.layers = a.layers;
      goal.radius = a.radius;
      flows.add(e, a.status !== NAV_ARRIVED, goal, t.x, t.y, a.floor);
    }
    flows.share();
    serveQueue();
    let sorted = true;
    for (let i = 0; i < n; i++) {
      byId[i] = agents.seek(i) * 0x10000 + i;
      sorted &&= i === 0 || (byId[i] as number) > (byId[i - 1] as number);
    }
    if (!sorted) byId.subarray(0, n).sort();
    for (let i = 0; i < n; i++) {
      const e = agents.seek((byId[i] as number) % 0x10000);
      if (a.status !== NAV_IDLE) steer(e, dt);
      else giveWay(e, dt);
    }
    flows.end();
    let longestWait = 0;
    for (let i = 0; i < n; i++) {
      agents.seek(i);
      if (!isDue() || a.status === NAV_IDLE) continue;
      waiting++;
      longestWait = Math.max(longestWait, step + 1 - a.searchAt);
    }
    onStats({
      nodes: searching.nodes,
      searches,
      waiting,
      longestWait,
      flowNodes: flows.nodes,
      flowFields: flows.started,
      repeated: searching.repeated,
      built: device.built - builtBefore,
    });
  };
}

/** Remembers the first points of a path. A link must not be cut in two: then the path ends where the link starts. */
function storePath(a: AgentCursor, path: PathBuffer): void {
  let end = Math.min(path.length - 1, MAX_CORNERS);
  if (path.link[end] !== 0) end--;
  for (let i = 0; i < end; i++) {
    a.cornerX.set(i, path.x[i] as number);
    a.cornerY.set(i, path.y[i] as number);
    a.cornerFloor.set(i, path.floor[i]!);
    a.cornerLink.set(i, path.link[i] as EntityId);
  }
  a.cornerCount = end;
  a.endX = path.x[end] as number;
  a.endY = path.y[end] as number;
  a.endFloor = path.floor[end]!;
  a.pathCut = end < path.length - 1;
  a.pathLeft = 0;
  for (let i = end + 1; i < path.length; i++) a.pathLeft += path.cost[i] as number;
}

function onLastLeg(a: AgentCursor): boolean {
  return a.corner === a.cornerCount && !a.pathCut;
}

/** Point `i` of the remembered path; from `cornerCount` on, its end. */
function cornerX(a: AgentCursor, i: number): number {
  return i < a.cornerCount ? a.cornerX.get(i) : a.endX;
}

function cornerY(a: AgentCursor, i: number): number {
  return i < a.cornerCount ? a.cornerY.get(i) : a.endY;
}

function linkTo(a: AgentCursor, i: number): EntityId {
  return i < a.cornerCount ? a.cornerLink.get(i) : NULL_ENTITY;
}

function cornerFloor(a: AgentCursor, i: number): number {
  return i < a.cornerCount ? a.cornerFloor.get(i) : a.endFloor;
}

/** Both landings must still be attached in the direction the agent chose. */
function crossing(
  device: NavigationDevice,
  a: AgentCursor,
  link: EntityId,
  x: number,
  y: number,
  floor: number,
  toX: number,
  toY: number,
  toFloor: number,
) {
  return device
    .linksFor(a.layers, a.radius)
    .find(
      (l) =>
        l.link.entity === link &&
        l.fromFloor === floor &&
        l.toFloor === toFloor &&
        l.fromX === x &&
        l.fromY === y &&
        l.toX === toX &&
        l.toY === toY,
    );
}

function activeCrossing(device: NavigationDevice, a: AgentCursor) {
  const x = a.pathNone ? a.endX : cornerX(a, a.corner - 2);
  const y = a.pathNone ? a.endY : cornerY(a, a.corner - 2);
  return crossing(device, a, a.link, x, y, a.floor, a.linkX, a.linkY, a.linkFloor);
}

/**
 * Commits the floor of a manual crossing. A cancelled or detached crossing returns
 * false. The game owns the transform and can place it at the exit on success.
 */
export function completeLink(world: World, e: EntityId): boolean {
  const device = world.getResource(NavigationCache);
  device.refresh();
  return world.mutate(e, NavAgent, (a) => {
    if (isNullEntity(a.link) || !a.linkManual || !activeCrossing(device, a)) return false;
    a.floor = a.linkFloor;
    a.link = NULL_ENTITY;
    return true;
  });
}
