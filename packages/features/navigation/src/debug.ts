import { Read, isNullEntity, type EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { detHypot } from "@takten/math";
import type { DebugDraw, DebugLayer, DebugRow } from "@takten/render";
import { Transform2D } from "@takten/transform";

import { Avoidance } from "./avoidance";
import { NavigationInternals, type SearchReason } from "./contract";
import {
  NAV_ARRIVED,
  NAV_FLOW,
  NAV_IDLE,
  NAV_LINK,
  NAV_MOVING,
  NAV_UNREACHABLE,
  NavAgent,
  NavAvoidance,
  Navigation,
  NavigationGrid,
  NavigationMesh,
  type NavGrid,
} from "./index";

const GROUND = 0x35c4c4;
const BLOCKED = 0xff5c5c;
const PATH = 0xffe066;
const GOAL = 0x7aa2ff;
/** Velocities are drawn as what they cover in this many seconds. */
const AHEAD = 0.5;
const STATUS = {
  [NAV_IDLE]: "idle",
  [NAV_MOVING]: "walks",
  [NAV_ARRIVED]: "arrived",
  [NAV_UNREACHABLE]: "no way to the goal",
  [NAV_LINK]: "crosses a link",
} as const;

function drawGrid(grid: NavGrid, out: DebugDraw, floor: number): void {
  const { cols, rows, cellSize, originX, originY } = grid;
  out.rect(originX, originY, cols * cellSize, rows * cellSize, { color: GROUND });
  const style = { color: BLOCKED, alpha: 0.25, fill: true };
  for (let row = 0; row < rows; row++) {
    // Blocked cells next to each other are one shape.
    for (let col = 0, start = -1; col <= cols; col++) {
      const blocked = col < cols && !grid.isWalkable(col, row, floor);
      if (blocked && start < 0) start = col;
      if (blocked || start < 0) continue;
      const x = originX + start * cellSize;
      out.rect(x, originY + row * cellSize, (col - start) * cellSize, cellSize, style);
      start = -1;
    }
  }
}

/** The remembered path of every agent that walks, and its goal. */
function drawAgents(
  app: App,
): (out: DebugDraw, picked: EntityId | undefined, floor: number) => void {
  const query = app.world.query(Read(NavAgent), Read(Transform2D));
  const [a, t] = query.cursors;
  return (out, picked, floor) => {
    for (let i = 0, n = query.count(); i < n; i++) {
      const isPicked = query.seek(i) === picked;
      if (a.floor !== floor || a.status === NAV_IDLE || a.status === NAV_ARRIVED) continue;
      const points = [t.x, t.y];
      if (!isNullEntity(a.link) && a.linkFloor === floor) points.push(a.linkX, a.linkY);
      let hasWay = !a.pathNone || a.flowing;
      for (let k = a.corner; hasWay && k < a.cornerCount; k++) {
        hasWay = a.cornerFloor.get(k) === floor;
        if (hasWay) points.push(a.cornerX.get(k), a.cornerY.get(k));
      }
      if (hasWay && a.endFloor === floor) points.push(a.endX, a.endY);
      const style = { color: PATH, alpha: isPicked ? 1 : 0.35, width: isPicked ? 2 : 1 };
      if (points.length > 2) out.path(points, false, style);
      if (isPicked && a.goalFloor === floor)
        out.circle(a.goalX, a.goalY, Math.max(a.stopDistance, 3), { color: GOAL });
    }
  };
}

/** Where the velocity of the picked agent may not go, because of others: red lines, with the velocity it has. */
function drawAvoidance(app: App): (out: DebugDraw, picked: EntityId) => void {
  const { world } = app;
  const avoidance = new Avoidance(world, app.get(NavigationInternals).surroundings);
  const point = { x: 0, y: 0 };
  const noWall = () => false;
  return (out, picked) => {
    if (!world.has(picked, NavAgent) || !world.has(picked, NavAvoidance)) return;
    const { x, y } = world.get(picked, Transform2D);
    const { vx, vy, speed } = world.get(picked, NavAgent);
    avoidance.begin();
    avoidance.solve(picked, vx, vy, speed, app.stepDt, noWall, point);
    out.line(x, y, x + vx * AHEAD, y + vy * AHEAD, { color: GROUND, width: 2 });
    const half = speed * AHEAD;
    avoidance.eachLine((px, py, dx, dy) => {
      // The part of the line that is closest to the agent.
      const along = px * dx + py * dy;
      const cx = x + (px - dx * along) * AHEAD;
      const cy = y + (py - dy * along) * AHEAD;
      out.line(cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half, { color: BLOCKED });
    });
  };
}

/**
 * The cells of the navigation mesh or the blocked cells of the grid, and the paths of agents. For the picked agent also
 * its goal, the velocities it avoids, and why it last searched since the layer is on. The rows are the work of the last
 * step.
 */
export const navigationDebug: DebugLayer = {
  name: "navigation",
  create(app) {
    const mesh = app.tryGet(NavigationMesh);
    const grid = app.tryGet(NavigationGrid);
    if (!mesh && !grid) return undefined;
    const { world } = app;
    const internals = app.get(NavigationInternals);
    const agents = drawAgents(app);
    const avoidance = drawAvoidance(app);
    let reasons: Map<EntityId, { readonly why: SearchReason; readonly step: number }> | undefined;
    let picked: EntityId | undefined;
    return {
      draw(out) {
        for (const { points } of mesh?.cells() ?? []) {
          out.path(points, true, { color: GROUND, alpha: 0.6 });
        }
        if (picked !== undefined && !world.has(picked, NavAgent)) picked = undefined;
        const floor = picked === undefined ? 0 : world.getField(picked, NavAgent, "floor");
        if (grid) drawGrid(grid.grid, out, floor);
        agents(out, picked, floor);
        if (picked !== undefined) avoidance(out, picked);
      },
      watch() {
        const known: NonNullable<typeof reasons> = new Map();
        reasons = known;
        internals.onSearch = (agent, why) =>
          void known.set(agent, { why, step: app.stepIndex + 1 });
        return {
          rows() {
            const { stats } = app.get(Navigation);
            const { nodes, searches, waiting, longestWait, flowNodes, flowFields } = stats;
            return [
              { name: "nodes searched", value: `${nodes} in ${searches} searches` },
              {
                name: "waiting for a way",
                value: `${waiting}`,
                ...(waiting > 0 && { state: "busy" }),
              },
              { name: "longest wait", value: `${longestWait} steps` },
              { name: "flow fields", value: `${flowNodes} nodes, ${flowFields} new` },
            ];
          },
          stop() {
            internals.onSearch = null;
            reasons = undefined;
            picked = undefined;
          },
        };
      },
      describe(entity) {
        if (!world.has(entity, NavAgent)) return [];
        if (reasons) picked = entity;
        const a = world.get(entity, NavAgent);
        const status = STATUS[a.status as keyof typeof STATUS];
        const rows: DebugRow[] = [
          { name: "status", value: status, ...(a.status === NAV_UNREACHABLE && { state: "bad" }) },
          {
            name: "follows",
            value: a.flowing ? "a flow field" : a.pathNone ? "nothing" : "a path",
          },
          { name: "goal", value: `${a.goalX.toFixed(1)}, ${a.goalY.toFixed(1)}` },
          { name: "speed", value: `${detHypot(a.vx, a.vy).toFixed(1)} of ${a.speed}` },
        ];
        if (grid && grid.grid.floors > 1) {
          rows.push(
            { name: "floor", value: String(a.floor) },
            { name: "goal floor", value: String(a.goalFloor) },
          );
          if (!isNullEntity(a.link))
            rows.push({ name: "landing floor", value: String(a.linkFloor) });
        }
        if (a.mode === NAV_FLOW && !a.flowing && !a.pathNone) {
          rows.push({ name: "flow", value: "no field for its goal", state: "busy" });
        }
        if (a.searchAt !== 0) {
          rows.push({ name: "searches", value: `in step ${a.searchAt} or later`, state: "busy" });
        }
        const last = reasons?.get(entity);
        if (last) rows.push({ name: "last search", value: `${last.why}, step ${last.step}` });
        return rows;
      },
    };
  },
};
