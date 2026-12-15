import { bool, defineComponent, f64, fixedArray, u16, u32 } from "@takten/ecs";

/** Numbers a blackboard can hold; a point takes two. */
export const MAX_BOARD = 16;
/** Nodes of one tree that remember something between two thoughts. */
export const MAX_CELLS = 32;
export const MAX_NODES = 64;

/** An entity that thinks. Set `tree`, at the latest when the entity is created. */
export const AiAgent = defineComponent(
  "AiAgent",
  {
    /** Handle from `Brain.tree` or `Ai.file`. Changing it stops the old tree and starts the new one. */
    tree: u32(0),
    /** Thinks every this many steps. Agents take turns, so that the work is spread over the steps. */
    every: u16(6),
    /** Think in the next step in any case, see `wake`. */
    wake: bool(false),
    /** Everything from here on is written by the engine. The tree the fields below belong to. */
    running: u32(0),
    /** See `cell` in `compile.ts`. */
    cells: fixedArray(u32(0), MAX_CELLS),
    board: fixedArray(f64(0), MAX_BOARD),
    /** Last result of every node, two bits each, for `explain`. */
    results: fixedArray(u32(0), MAX_NODES / 16),
  },
  { storage: "sparse", capacity: 1024 },
);
