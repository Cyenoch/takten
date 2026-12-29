import { defineRawResource } from "@takten/ecs";

import { NavigationInternals, type NavigationBackend } from "../contract";
import { checkFlowFields } from "../flowFields";
import { NavigationGrid, provideNavigationGrid } from "../layer";
import type { NavMeshFeed } from "../mesh/source";
import { GridDevice, type FlowField } from "./device";
import { gridCapacity, NavGrid, NavGridInfo, type NavGridShape } from "./grid";
import type { GridDiagonals } from "./search";

export { NavigationGrid };

export interface GridNavigationOptions extends NavGridShape {
  /** Initial cells, as for `NavGrid.fill`; all walkable by default. */
  readonly areaOf?: (col: number, row: number, floor: number) => number | boolean;
  /**
   * Largest grid `grid.reset()` may switch to, defaulting to this one. Snapshots keep two bytes per cell, including
   * the effective area at the last step. A workspace uses 32 bytes per cell, plus 4 after the first gated
   * corridor. All walks between links share the workspace.
   */
  readonly maxCells?: number;
  /**
   * Goals that agents in flow mode can share fields for at once; agents of the others use paths. It must be the same
   * on every machine. Default: 8.
   */
  readonly maxFlowFields?: number;
}

export interface GridFlowOptions {
  /** Bits of the area and link layers that may be used. Default: 1. */
  readonly layers?: number;
  /**
   * Extra clear cells required around the occupied cell in every direction (Chebyshev clearance).
   * `0` (default) allows 1-cell passages; `1` requires a 3x3 open square (blocks 1- and 2-cell gaps).
   * Takes precedence over `radius` when both are provided.
   */
  readonly radiusCells?: number;
  /**
   * Body radius in world units to keep clear of walls (same semantics as `NavFilter.radius`).
   * Ignored when `radiusCells` is provided.
   */
  readonly radius?: number;
}

/** Grid editing and queries in cells, for games whose rules are about cells. */
export interface NavigationGridApi {
  readonly grid: NavGrid;
  /**
   * Adds holes that follow the World, such as `colliderFeed` of `@takten/navigation/physics2d`: they block every cell
   * they touch. As for a mesh, add the same feeds in the same order on every machine, before the first step.
   */
  addFeed(feed: NavMeshFeed): void;
  /** Cheapest path cell by cell, with both ends, or null when there is none. */
  findCellPath(
    from: number,
    to: number,
    options?: { readonly layers?: number; readonly diagonals?: GridDiagonals },
  ): number[] | null;
  /**
   * The way to one or more goal cells from everywhere; null when no valid goal is reachable/standable.
   * Supports multi-source goal lists (each cell's distance equals the shortest path to the nearest valid goal)
   * and body-clearance filtering via `radiusCells` or `radius`. Costs are cached until the map changes.
   * Read it at once: a later call may reuse it.
   */
  flowField(goal: number | readonly number[], options?: number | GridFlowOptions): FlowField | null;
}

/** A map of square cells: fast to edit, fits tile maps. */
export function gridNavigation(options: GridNavigationOptions): NavigationBackend {
  const size = gridCapacity(options);
  const maxCells = options.maxCells ?? size;
  if (!Number.isInteger(maxCells) || maxCells < size || maxCells > 0x7fffffff) {
    throw new Error(
      `[navigation] maxCells must hold ${size} cells and fit in a signed 32-bit index, got ${maxCells}`,
    );
  }
  const Cells = defineRawResource("NavGridCells", maxCells);
  const Seen = defineRawResource("NavGridSeen", maxCells);
  const maxFlowFields = checkFlowFields(options.maxFlowFields ?? 8);
  const capabilities = { deterministic: true, rollback: true };
  return {
    name: "grid",
    capabilities,
    register(b) {
      b.resource(NavGridInfo, Cells, Seen);
      provideNavigationGrid(b, capabilities, (app) => {
        const current = () => app.get(NavigationInternals).device as GridDevice;
        const device = () => {
          const d = current();
          d.refresh();
          return d;
        };
        return {
          get grid() {
            return current().grid;
          },
          addFeed(feed) {
            current().addFeed(feed);
          },
          findCellPath: (from, to, { layers = 1, diagonals = "clear" } = {}) =>
            device().findCellPath(from, to, layers, diagonals),
          flowField: (goal, options = 1) => {
            const d = device();
            const opts: GridFlowOptions =
              typeof options === "number" ? { layers: options } : options;
            const layers = opts.layers ?? 1;
            let rings = 0;
            if (opts.radiusCells !== undefined) {
              if (!Number.isInteger(opts.radiusCells) || opts.radiusCells < 0) {
                throw new Error(
                  `[navigation] flowField radiusCells must be a non-negative integer, got ${String(opts.radiusCells)}`,
                );
              }
              rings = opts.radiusCells;
            } else if (opts.radius !== undefined) {
              if (!Number.isFinite(opts.radius) || opts.radius < 0) {
                throw new Error(
                  `[navigation] flowField radius must be a non-negative finite number, got ${String(opts.radius)}`,
                );
              }
              rings = d.ringsOf(opts.radius);
            }
            return d.wholeField(goal, layers, rings);
          },
        };
      });
    },
    create({ world }, areas, surroundings) {
      const grid: NavGrid = new NavGrid(world, world.rawResource(Cells), () => device.invalidate());
      const device = new GridDevice(
        grid,
        areas,
        surroundings,
        maxFlowFields,
        world.rawResource(Seen),
      );
      grid.reset(options);
      if (options.areaOf) grid.fill(options.areaOf);
      return device;
    },
  };
}
