import { entitySlot, NULL_ENTITY, type EntityId } from "@takten/ecs";
import type { App } from "@takten/core";

import { readSlot, writeSlot, type BoardDocs, type BoardSlot, type SquadBoard } from "./board";
import type { Mind, Status } from "./brain";
import type { Machine, Node, Option, Tree } from "./compile";
import { AiAgent, MAX_BOARD, MAX_CELLS, MAX_NODES } from "./components";
import { endTurn, Squad, squadOf, takeTurn } from "./squad";

const RESULTS = ["success", "failure", "running"] as const satisfies readonly Status[];
const RESULT_WORDS = MAX_NODES / 16;

export interface NodeReport {
  /** `"0.2"`: child 2 of child 0 of the root, which is `""`. */
  readonly path: string;
  readonly type: Node["doc"]["type"];
  /** Of the action or check; the current state of a machine. */
  readonly name: string | undefined;
  /** At its last thought; undefined if it was never reached. */
  readonly result: Status | undefined;
  /** What an option of a utility node would score now, without momentum. */
  readonly score: number | undefined;
}

function shape(x: number, curve: Option["considerations"][number]["curve"]): number {
  switch (curve) {
    case "linear":
      return x;
    case "square":
      return x * x;
    case "root":
      return Math.sqrt(x);
    case "smooth":
      return x * x * (3 - 2 * x);
  }
}

/** Runs trees on the numbers in the Arena and keeps nothing itself between two thoughts. */
export class Executor {
  private readonly cells;
  private readonly boards;
  private readonly results;
  private tree!: Tree;
  private cellBase = 0;
  private boardBase = 0;
  private resultBase = 0;
  private readonly squadBoards;
  private squadBase = 0;
  private squadSlots: ReadonlyMap<string, BoardSlot> | undefined;
  private readonly squad: Mind<BoardDocs>["board"];
  /** The nodes of a thought that is watched, by index, and what options scored in it. */
  private reached: Map<number, NodeReport> | undefined;
  private readonly mind: { -readonly [K in keyof Mind]: Mind[K] };
  /** Which node uses which part of the entity. Only within one thought. */
  private readonly claims = new Map<string, number>();
  /** Index of the action that runs or is being stopped. */
  private acting = -1;

  constructor(private readonly app: App) {
    const { world } = app;
    this.cells = world.col(AiAgent, "cells");
    this.boards = world.col(AiAgent, "board");
    this.results = world.col(AiAgent, "results");
    this.squadBoards = world.col(Squad, "board");
    const shared = (key: string): BoardSlot => {
      const found = this.squadSlots?.get(key);
      if (!found) throw new Error(`[ai] the blackboard of the squad has no key "${key}"`);
      return found;
    };
    this.squad = {
      get: (key) => readSlot(this.squadBoards, this.squadBase, shared(key)) as never,
      set: (key, value) =>
        writeSlot(this.app.world, this.squadBoards, this.squadBase, shared(key), value),
    };
    const slot = (key: string): BoardSlot => {
      const found = this.tree.brain.slots.get(key);
      if (!found) throw new Error(`[ai] brain "${this.tree.brain.name}" has no key "${key}"`);
      return found;
    };
    this.mind = {
      app,
      world,
      entity: NULL_ENTITY,
      squad: undefined,
      step: 0,
      elapsed: 0,
      board: {
        get: (key) => readSlot(this.boards, this.boardBase, slot(key)) as never,
        set: (key, value) =>
          writeSlot(this.app.world, this.boards, this.boardBase, slot(key), value),
      },
      claim: (part) => void this.claims.set(part, this.acting),
      owns: (part) => (this.claims.get(part) ?? this.acting) === this.acting,
    };
  }

  /** Points at an agent. Valid until a component is added or removed. */
  private select(entity: EntityId, tree: Tree, onlyReads = false): void {
    const row = this.app.world.indexOf(entity, AiAgent);
    this.tree = tree;
    this.cellBase = row * MAX_CELLS;
    this.boardBase = row * MAX_BOARD;
    this.resultBase = row * RESULT_WORDS;
    this.mind.entity = entity;
    this.mind.step = this.app.stepIndex;
    const { squad } = tree.brain;
    const of = squad && squadOf(this.app.world, entity);
    // The first to ask fills the blackboard with its initial values, and that must be a step.
    const isEmpty = of === undefined || this.app.world.getField(of, Squad, "boardId") === 0;
    this.mind.squad =
      of === undefined || (onlyReads && isEmpty)
        ? undefined
        : this.squadBoard(of, squad as SquadBoard);
  }

  squadBoard(squad: EntityId, board: SquadBoard): Mind<BoardDocs>["board"] {
    const { world } = this.app;
    const id = world.getField(squad, Squad, "boardId");
    if (id !== 0 && id !== board.id) {
      throw new Error(`[ai] squad ${squad} uses another blackboard than "${board.name}"`);
    }
    this.squadBase = world.indexOf(squad, Squad) * MAX_BOARD;
    this.squadSlots = board.slots;
    if (id === 0) {
      world.setField(squad, Squad, "boardId", board.id);
      for (const slot of board.slots.values()) {
        writeSlot(this.app.world, this.squadBoards, this.squadBase, slot, slot.initial);
      }
    }
    return this.squad;
  }

  board(entity: EntityId, tree: Tree): Mind<BoardDocs>["board"] {
    this.select(entity, tree);
    return this.mind.board;
  }

  start(entity: EntityId, tree: Tree): void {
    this.select(entity, tree);
    this.app.world.markMutated();
    this.cells.fill(0, this.cellBase, this.cellBase + MAX_CELLS);
    this.boards.fill(0, this.boardBase, this.boardBase + MAX_BOARD);
    this.results.fill(0, this.resultBase, this.resultBase + RESULT_WORDS);
    for (const slot of tree.brain.slots.values()) {
      writeSlot(this.app.world, this.boards, this.boardBase, slot, slot.initial);
    }
  }

  /** Stops whatever runs. Cooldowns go on. */
  halt(entity: EntityId, tree: Tree): void {
    this.select(entity, tree);
    this.claims.clear();
    this.stop(tree.root);
  }

  think(entity: EntityId, tree: Tree): void {
    this.select(entity, tree);
    this.claims.clear();
    this.run(tree.root);
  }

  /** Thinks, and returns the nodes that were reached. */
  trace(entity: EntityId, tree: Tree): NodeReport[] {
    this.reached = new Map();
    try {
      this.think(entity, tree);
      return [...this.reached].sort(([a], [b]) => a - b).map(([, node]) => node);
    } finally {
      this.reached = undefined;
    }
  }

  /** Every node in the order of the tree. */
  report(entity: EntityId, tree: Tree): NodeReport[] {
    this.select(entity, tree, true);
    const out: NodeReport[] = [];
    const visit = (node: Node, score?: number) => {
      const { doc, path, index, children } = node;
      const word = this.results[this.resultBase + (index >> 4)] as number;
      const result = RESULTS[((word >>> ((index & 15) * 2)) & 3) - 1];
      out.push({ path, type: doc.type, name: this.nameOf(node), result, score });
      children.forEach((child, i) => {
        const option = node.options[i];
        visit(child, option && this.score(option));
      });
    };
    visit(tree.root);
    return out;
  }

  private nameOf({ doc, machine, cell }: Node): string | undefined {
    if ("name" in doc) return doc.name;
    return machine?.states[(this.cells[this.cellBase + cell] as number) - 1]?.name;
  }

  private get(node: Node, offset = 0): number {
    return this.cells[this.cellBase + node.cell + offset] as number;
  }

  private set(node: Node, value: number, offset = 0): void {
    this.app.world.markMutated();
    this.cells[this.cellBase + node.cell + offset] = value;
  }

  private run(node: Node): Status {
    const status = this.tick(node);
    this.note(node, status);
    return status;
  }

  private note(node: Node, status: Status): void {
    const at = this.resultBase + (node.index >> 4);
    const shift = (node.index & 15) * 2;
    const word = this.results[at] as number;
    this.app.world.markMutated();
    this.results[at] = (word & ~(3 << shift)) | ((RESULTS.indexOf(status) + 1) << shift);
    if (!this.reached) return;
    const { path, index, doc } = node;
    const score = this.reached.get(index)?.score;
    this.reached.set(index, {
      path,
      type: doc.type,
      name: this.nameOf(node),
      result: status,
      score,
    });
  }

  private tick(node: Node): Status {
    const { doc, children } = node;
    const child = children[0] as Node;
    const now = this.mind.step;
    switch (doc.type) {
      case "act":
        return this.act(node);
      case "check":
        return this.test(node) ? "success" : "failure";
      case "sequence":
        return this.inOrder(node, "failure");
      case "selector":
        return this.inOrder(node, "success");
      case "priority":
        return this.byPriority(node);
      case "parallel":
        return this.together(node, doc.until);
      case "guard":
        if (this.test(node)) return this.around(node, this.run(child));
        this.stop(node);
        return "failure";
      case "invert": {
        const status = this.around(node, this.run(child));
        return status === "running" ? status : status === "success" ? "failure" : "success";
      }
      case "succeed":
        return this.around(node, this.run(child)) === "running" ? "running" : "success";
      case "repeat": {
        const status = this.run(child);
        const done = Math.max(0, this.get(node) - 1) + (status === "success" ? 1 : 0);
        // One round per thought, so that a child that ends at once cannot hang the game.
        const over = status === "failure" || (doc.times > 0 && done >= doc.times);
        this.set(node, over ? 0 : done + 1);
        return over ? status : "running";
      }
      case "cooldown": {
        const wasRunning = this.get(node) !== 0;
        if (!wasRunning && now < this.get(node, 1)) return "failure";
        const status = this.around(node, this.run(child));
        if (status === "success" || (status === "failure" && wasRunning)) {
          this.set(node, now + doc.steps, 1);
        }
        return status;
      }
      case "timeout": {
        if (this.get(node) === 0) this.set(node, now + 1);
        else if (now - (this.get(node) - 1) >= doc.steps) {
          this.stop(node);
          return "failure";
        }
        const status = this.run(child);
        if (status !== "running") this.set(node, 0);
        return status;
      }
      case "turn": {
        const { world, entity } = this.mind;
        const isRunning = this.get(node) !== 0;
        if (!takeTurn(world, entity, doc.kind, doc.priority ?? 0, isRunning, now)) {
          this.stop(node);
          return "failure";
        }
        this.claims.set("turn", node.index);
        const status = this.around(node, this.run(child));
        if (status !== "running") endTurn(world, entity);
        return status;
      }
      case "machine":
        return this.byState(node, node.machine as Machine);
      case "utility":
        return this.byScore(node, doc.momentum ?? 0);
      case "tree":
        throw new Error(`[ai] tree file "${doc.file}" was not put in`);
      case "wait": {
        if (this.get(node) === 0) this.set(node, now + 1);
        if (now - (this.get(node) - 1) < doc.steps) return "running";
        this.set(node, 0);
        return "success";
      }
    }
  }

  private act(node: Node): Status {
    const { action, params } = node;
    if (this.get(node) === 0) this.set(node, this.mind.step + 1);
    this.mind.elapsed = this.mind.step - (this.get(node) - 1);
    this.acting = node.index;
    const status = action?.tick(this.mind, params) ?? "failure";
    if (status !== "running") this.set(node, 0);
    return status;
  }

  private test(node: Node): boolean {
    const { doc, check, params } = node;
    this.mind.elapsed = 0;
    return check?.test(this.mind, params) !== ("not" in doc && doc.not === true);
  }

  /** Remembers that a node with one child is running, so that `stop` reaches the child. */
  private around(node: Node, status: Status): Status {
    this.set(node, status === "running" ? 1 : 0);
    return status;
  }

  private inOrder(node: Node, end: Status): Status {
    const { children } = node;
    for (let i = Math.max(0, this.get(node) - 1); i < children.length; i++) {
      const status = this.run(children[i] as Node);
      if (status === "running" || status === end) {
        this.set(node, status === "running" ? i + 1 : 0);
        return status;
      }
    }
    this.set(node, 0);
    return end === "failure" ? "success" : "failure";
  }

  private byPriority(node: Node): Status {
    const { children } = node;
    const current = this.get(node) - 1;
    for (let i = 0; i < children.length; i++) {
      const status = this.run(children[i] as Node);
      if (status === "failure") continue;
      if (current > i) this.stop(children[current] as Node);
      this.set(node, status === "running" ? i + 1 : 0);
      return status;
    }
    this.set(node, 0);
    return "failure";
  }

  private byState(node: Node, machine: Machine): Status {
    const { children } = node;
    const now = this.mind.step;
    /** Returns how the machine ended, or undefined. */
    const enter = (state: number): Status | undefined => {
      const end = machine.states[state]?.end;
      this.set(node, end ? 0 : state + 1);
      this.set(node, now, 1);
      return end;
    };
    const next = (current: number, result: Status | undefined): number => {
      const steps = now - this.get(node, 1);
      this.mind.elapsed = 0;
      const found = machine.transitions.find(
        (t) =>
          (t.from === current || (t.from < 0 && t.to !== current)) &&
          t.on === result &&
          steps >= t.after &&
          (!t.check || t.check.test(this.mind, t.params) !== t.not),
      );
      return found ? found.to : -1;
    };
    if (this.get(node) === 0) {
      const end = enter(machine.start);
      if (end) return end;
    } else {
      const current = this.get(node) - 1;
      const to = next(current, undefined);
      if (to >= 0) {
        this.stop(children[machine.states[current]?.child ?? -1] as Node);
        const end = enter(to);
        if (end) return end;
      }
    }
    const current = this.get(node) - 1;
    const status = this.run(children[machine.states[current]?.child ?? -1] as Node);
    if (status === "running") return status;
    const to = next(current, status);
    return (to >= 0 ? enter(to) : undefined) ?? "running";
  }

  private score(option: Option): number {
    this.mind.elapsed = 0;
    const { considerations, weight } = option;
    const raise = 1 - 1 / considerations.length;
    let product = weight;
    for (const { score, params, from, to, curve } of considerations) {
      if (product === 0) break;
      const x = (score.value(this.mind, params) - from) / (to - from);
      const s = shape(x > 0 ? Math.min(1, x) : 0, curve);
      product *= s + (1 - s) * raise * s;
    }
    return product;
  }

  private byScore(node: Node, momentum: number): Status {
    const { children, options } = node;
    let current = this.get(node) - 1;
    const scores = options.map((o, i) => this.score(o) * (i === current ? 1 + momentum : 1));
    scores.forEach((score, i) => {
      const { index, path, doc } = children[i] as Node;
      const name = "name" in doc ? doc.name : undefined;
      this.reached?.set(index, { path, type: doc.type, name, result: undefined, score });
    });
    for (;;) {
      let best = -1;
      for (let i = 0; i < scores.length; i++) {
        const score = scores[i] as number;
        if (score > 0 && (best < 0 || score > (scores[best] as number))) best = i;
      }
      // Before the new one starts: both may steer the same body.
      if (current >= 0 && current !== best) this.stop(children[current] as Node);
      current = -1;
      const status = best < 0 ? "failure" : this.run(children[best] as Node);
      this.set(node, status === "running" ? best + 1 : 0);
      if (best < 0 || status !== "failure") return status;
      scores[best] = 0;
    }
  }

  private together(node: Node, until: "all" | "one"): Status {
    const { children } = node;
    const end = until === "all" ? "failure" : "success";
    let done = this.get(node) === 0 ? 0 : this.get(node, 1);
    let running = false;
    this.set(node, 1);
    for (let i = 0; i < children.length; i++) {
      if ((done >>> (i * 2)) & 3) continue;
      const status = this.run(children[i] as Node);
      if (status === "running") {
        running = true;
        continue;
      }
      done |= 1 << (i * 2);
      this.set(node, done >>> 0, 1);
      if (status !== end) continue;
      this.stop(node);
      return end;
    }
    if (running) return "running";
    this.set(node, 0);
    return end === "failure" ? "success" : "failure";
  }

  /** Stops the node if it is running, children first. */
  private stop(node: Node): void {
    if (node.cell < 0 || this.get(node) === 0) return;
    const { doc, action, params, children } = node;
    for (const child of children) this.stop(child);
    if (action) {
      this.mind.elapsed = this.mind.step - (this.get(node) - 1);
      this.acting = node.index;
      action.stop?.(this.mind, params);
    }
    this.set(node, 0);
    if (doc.type === "cooldown") this.set(node, this.mind.step + doc.steps, 1);
    // Unless another `turn` node has gone on with it in this thought.
    if (doc.type === "turn" && (this.claims.get("turn") ?? node.index) === node.index) {
      endTurn(this.mind.world, this.mind.entity);
    }
  }
}

/** Agents of one step in an order that depends on nothing but the entities. */
export const bySlot = (a: EntityId, b: EntityId): number => entitySlot(a) - entitySlot(b);
