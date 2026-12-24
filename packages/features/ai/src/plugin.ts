import type { EntityId, SlotIndex } from "@takten/ecs";
import { DataReader, type AssetsApi } from "@takten/assets";
import type { App, Plugin } from "@takten/core";

import type { Board, BoardDocs, SquadBoard } from "./board";
import type { AnyBrain, Brain } from "./brain";
import { readRoot, type Tree } from "./compile";
import { AiAgent } from "./components";
import type { NodeDoc } from "./doc";
import { bySlot, Executor, type NodeReport } from "./executor";
import { Ai, makeTreeLoader, provideAi, type TextEffectReader } from "./layer";
import { createTurns, Squad, SquadMember } from "./squad";
import { lazyPlaces } from "./surround";

export { Ai };

/** A tree in a file: `{ "brain": "guard", "root": { ... } }`. */
export interface TreeDoc {
  readonly brain: string;
  readonly root: NodeDoc;
}

export interface AiApi {
  /** Adds a tree written in code, ready at once. Defining a name again differently throws. */
  define(name: string, brain: AnyBrain, root: NodeDoc): number;
  /** Handle of a tree file; loads it on first use. Wait for `assets.whenLoaded()` before simulating. */
  file(path: string): number;
  /**
   * What an agent knows, for other systems. Use it at once: the next call or thought moves it to another agent.
   * The agent must have thought with a tree of this brain.
   */
  board<B extends BoardDocs, A, C, S>(entity: EntityId, brain: Brain<B, A, C, S>): Board<B>;
  /** What a squad knows together, for other systems. Use it at once, like `board`. */
  squadBoard<Q extends BoardDocs>(squad: EntityId, board: SquadBoard<Q>): Board<Q>;
  /** Every node with its last result, in the order of the tree. Empty before the first thought. For debugging. */
  explain(entity: EntityId): readonly NodeReport[];
  /**
   * Keeps the last `length` thoughts of an agent (default 120) to see why it changed its mind. For debugging: it is
   * outside the Arena, and a step that runs again after a rollback replaces what it had recorded.
   */
  watch(entity: EntityId, length?: number): ThoughtLog;
}

/** One thought: only the nodes it reached, in the order of the tree, and the options of utility nodes it weighed. */
export interface Thought {
  readonly step: number;
  readonly nodes: readonly NodeReport[];
}

export interface ThoughtLog {
  /** Oldest first. */
  readonly thoughts: readonly Thought[];
  stop(): void;
}
export interface AiOptions {
  /** Every brain that tree files may name. */
  readonly brains: readonly AnyBrain[];
  /** Loads the text of a tree file, e.g. `platform.fetchText`. Not needed if every tree is defined in code. */
  readonly readText?: TextEffectReader;
}

class Library implements AiApi {
  readonly executor: Executor;
  /** Content of the trees written in code, by name. */
  private readonly defined = new Map<string, string>();
  private readonly files;
  private readonly watchers = new Map<EntityId, Set<(thought: Thought) => void>>();

  constructor(
    private readonly app: App,
    private readonly assets: AssetsApi,
    options: AiOptions,
  ) {
    this.executor = new Executor(app);
    this.files = assets.setLoader<Tree>(
      "behaviorTree",
      makeTreeLoader(options.brains, options.readText),
    );
  }

  release(): void {
    this.files.release();
  }

  define(name: string, brain: AnyBrain, root: NodeDoc): number {
    const text = JSON.stringify([brain.name, root]);
    const known = this.defined.get(name);
    if (known === text) return this.file(name);
    if (known !== undefined) throw new Error(`[ai] tree "${name}" is already defined differently`);
    // Read first: a tree with a mistake gets no handle.
    const tree = readRoot(new DataReader(root, `"${name}"`), brain);
    this.defined.set(name, text);
    return this.files.replace(name, () => tree);
  }

  file(path: string): number {
    return this.assets.byPath("behaviorTree", path);
  }

  board<B extends BoardDocs, A, C, S>(entity: EntityId, brain: Brain<B, A, C, S>): Board<B> {
    const tree = this.running(entity);
    if (tree?.brain !== brain) {
      throw new Error(`[ai] entity ${entity} has not thought with the brain "${brain.name}"`);
    }
    return this.executor.board(entity, tree) as unknown as Board<B>;
  }

  explain(entity: EntityId): readonly NodeReport[] {
    const tree = this.running(entity);
    return tree ? this.executor.report(entity, tree) : [];
  }

  squadBoard<Q extends BoardDocs>(squad: EntityId, board: SquadBoard<Q>): Board<Q> {
    return this.executor.squadBoard(squad, board as unknown as SquadBoard) as unknown as Board<Q>;
  }

  watch(entity: EntityId, length = 120): ThoughtLog {
    const thoughts: Thought[] = [];
    const watcher = (thought: Thought) => {
      while ((thoughts.at(-1)?.step ?? -1) >= thought.step) thoughts.pop();
      thoughts.push(thought);
      if (thoughts.length > length) thoughts.shift();
    };
    const watchers = this.watchers.get(entity) ?? new Set();
    this.watchers.set(entity, watchers.add(watcher));
    return {
      thoughts,
      stop: () => {
        watchers.delete(watcher);
        if (watchers.size === 0) this.watchers.delete(entity);
      },
    };
  }

  think(entity: EntityId, tree: Tree): void {
    const watchers = this.watchers.size > 0 ? this.watchers.get(entity) : undefined;
    if (!watchers) return this.executor.think(entity, tree);
    const nodes = this.executor.trace(entity, tree);
    for (const watcher of watchers) watcher({ step: this.app.stepIndex, nodes });
  }

  treeOf(handle: number): Tree {
    const tree = this.files.get(handle);
    if (tree) return tree;
    const status = this.assets.status(handle);
    const reason = status.state === "failed" ? status.error.message : "it is still loading";
    throw new Error(`[ai] tree "${this.assets.nameOf(handle)}" cannot be used: ${reason}`);
  }

  private running(entity: EntityId): Tree | undefined {
    const handle = this.app.world.getField(entity, AiAgent, "running");
    return handle === 0 ? undefined : this.treeOf(handle);
  }
}

/** Agents think in `preUpdate`, so systems in `update` act on this step's decisions. */
export function aiPlugin(options: AiOptions): Plugin {
  return {
    name: "ai",
    requires: ["assets"],
    build(b) {
      b.component(AiAgent, Squad, SquadMember);
      // Compiled trees never change, and the executor keeps nothing between steps.
      provideAi(
        b,
        (app, assets) => {
          const library = new Library(app, assets, options);
          app.registerBudget("ai", "agents", "count", app.world.maxEntities, () => ({
            used: app.world.componentCount(AiAgent),
            capacity: app.world.maxEntities,
          }));
          return { api: library, release: () => library.release() };
        },
        lazyPlaces,
      );
      b.system("preUpdate", "ai.think", (app) => {
        const { world } = app;
        const library = app.get(Ai) as Library;
        const { executor } = library;
        const agents = world.query(AiAgent);
        const ac = world.columns(AiAgent);
        const aTree = ac.tree;
        const aRunning = ac.running;
        const aWake = ac.wake;
        const aEvery = ac.every;
        const due: EntityId[] = [];
        return () => {
          due.length = 0;
          const stepIndex = app.stepIndex;
          const slots = agents.slots();
          for (let i = 0, n = slots.length; i < n; i++) {
            const slot = slots[i]!;
            const entity = world.entityAtSlot(slot as SlotIndex);
            const row = world.indexOf(entity, AiAgent);
            const rawEvery = aEvery[row]!;
            const every = rawEvery > 1 ? rawEvery : 1;
            const changed = aTree[row] !== aRunning[row];
            if (changed || aWake[row] !== 0 || (stepIndex + slot) % every === 0) due.push(entity);
          }
          if (due.length === 0) return;
          if (due.length > 1) due.sort(bySlot);
          for (let i = 0, n = due.length; i < n; i++) {
            const entity = due[i]!;
            const row = world.indexOf(entity, AiAgent);
            if (row < 0) continue;
            if (aWake[row] !== 0) {
              world.markMutated();
              aWake[row] = 0;
            }
            const handle = aTree[row]!;
            const before = aRunning[row]!;
            if (handle !== before) {
              if (before !== 0) executor.halt(entity, library.treeOf(before));
              if (handle !== 0) executor.start(entity, library.treeOf(handle));
              world.markMutated();
              aRunning[row] = handle;
            }
            if (handle !== 0) library.think(entity, library.treeOf(handle));
          }
        };
      });
      b.system("preUpdate", "ai.turns", createTurns);
    },
  };
}
