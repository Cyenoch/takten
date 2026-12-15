import type { DataReader } from "@takten/assets";

import type { Action, AnyBrain, Check, Score } from "./brain";
import { MAX_CELLS, MAX_NODES } from "./components";
import { readNode, type Curve, type LeafNames, type NodeDoc, type Params } from "./doc";

/** A node ready to run. Immutable, so it needs no place in the Arena. */
export interface Node {
  readonly index: number;
  readonly doc: NodeDoc;
  /** `"0.2"`: child 2 of child 0 of the root, which is `""`. */
  readonly path: string;
  readonly children: readonly Node[];
  /**
   * Where the agent keeps the node's number, or -1. 0 means that the node is not running. Otherwise it is
   * - the current child + 1 (sequence, selector, priority, utility),
   * - the current state + 1, plus the step it was entered in in the next cell (machine),
   * - 1, plus two bits with the result of each child in the next cell (parallel),
   * - successes so far + 1 (repeat),
   * - the step it started in + 1 (act, wait, timeout),
   * - 1 (guard, invert, succeed, turn, cooldown). The next cell of a cooldown is the step it is over, and stays.
   */
  readonly cell: number;
  readonly action: Action | undefined;
  readonly check: Check | undefined;
  readonly params: Params;
  readonly options: readonly Option[];
  readonly machine: Machine | undefined;
}

export interface Machine {
  readonly start: number;
  readonly states: readonly {
    readonly name: string;
    /** Index in `children`, or -1 for an end. */
    readonly child: number;
    readonly end: "success" | "failure" | undefined;
  }[];
  readonly transitions: readonly {
    /** State, or -1 for any. */
    readonly from: number;
    readonly to: number;
    readonly check: Check | undefined;
    readonly params: Params;
    readonly not: boolean;
    readonly after: number;
    readonly on: "success" | "failure" | undefined;
  }[];
}

function compileMachine(brain: AnyBrain, doc: Extract<NodeDoc, { type: "machine" }>): Machine {
  const names = Object.keys(doc.states).sort();
  let child = 0;
  return {
    start: names.indexOf(doc.start),
    states: names.map((name) => {
      const end = doc.states[name]?.end;
      return { name, child: end ? -1 : child++, end };
    }),
    transitions: doc.transitions.map(({ from, to, when, after = 0, on }) => {
      const check = when && brain.checks.get(when.name);
      return {
        from: names.indexOf(from),
        to: names.indexOf(to),
        check,
        params: { ...check?.params, ...when?.with },
        not: when?.not ?? false,
        after,
        on,
      };
    }),
  };
}

export interface Option {
  readonly weight: number;
  readonly considerations: readonly {
    readonly score: Score;
    readonly params: Params;
    readonly from: number;
    readonly to: number;
    readonly curve: Curve;
  }[];
}

export interface Tree {
  readonly brain: AnyBrain;
  readonly root: Node;
}

const TWO_CELLS: readonly NodeDoc["type"][] = ["parallel", "cooldown", "machine"];

const childrenOf = (d: NodeDoc): readonly NodeDoc[] => {
  if (d.type === "utility") return d.options.map((o) => o.child);
  if (d.type === "machine") {
    const states = Object.keys(d.states).sort();
    return states.flatMap((name) => d.states[name]?.child ?? []);
  }
  return "children" in d ? d.children : "child" in d ? [d.child] : [];
};

const namesOf = (brain: AnyBrain): LeafNames => ({
  actions: new Map([...brain.actions].map(([name, a]) => [name, a.params ?? {}])),
  checks: new Map([...brain.checks].map(([name, c]) => [name, c.params ?? {}])),
  scores: new Map([...brain.scores].map(([name, s]) => [name, s.params ?? {}])),
});

/** A tree as read from a file, which may still refer to others. */
export interface TreeRoot {
  readonly brain: AnyBrain;
  readonly root: NodeDoc;
}

/** Reads a tree file: `{ "brain": "guard", "root": { ... } }`. */
export function readTree(r: DataReader, brains: readonly AnyBrain[]): TreeRoot {
  r.only("brain", "root");
  const name = r.at("brain").oneOf(brains.map((b) => b.name));
  const brain = brains.find((b) => b.name === name) as AnyBrain;
  return { brain, root: readNode(r.at("root"), namesOf(brain)) };
}

/** Trees from code go through the same checks as files. */
export function readRoot(r: DataReader, brain: AnyBrain): Tree {
  return compileTree(r, { brain, root: readNode(r, namesOf(brain)) });
}

/** The file names in a tree, each once. */
export function treesIn(d: NodeDoc, out = new Set<string>()): ReadonlySet<string> {
  if (d.type === "tree") out.add(d.file);
  for (const child of childrenOf(d)) treesIn(child, out);
  return out;
}

/** Puts in the trees of other files. They must not refer to more. */
export function insertTrees(d: NodeDoc, trees: ReadonlyMap<string, NodeDoc>): NodeDoc {
  const insert = (child: NodeDoc) => insertTrees(child, trees);
  if (d.type === "tree") return trees.get(d.file) as NodeDoc;
  if (d.type === "utility") {
    return { ...d, options: d.options.map((o) => ({ ...o, child: insert(o.child) })) };
  }
  if (d.type === "machine") {
    const states = Object.entries(d.states).map(
      ([name, state]) => [name, state.child ? { child: insert(state.child) } : state] as const,
    );
    return { ...d, states: Object.fromEntries(states) };
  }
  if ("children" in d) return { ...d, children: d.children.map(insert) };
  return "child" in d ? { ...d, child: insert(d.child) } : d;
}

/** `r` is where the root was read from, for saying that the tree is too large. */
export function compileTree(r: DataReader, { brain, root }: TreeRoot): Tree {
  const [file] = treesIn(root);
  if (file !== undefined) r.fail(`only tree files can refer to others, such as "${file}"`);
  let nodes = 0;
  let cells = 0;
  const visit = (d: NodeDoc, path: string): Node => {
    const index = nodes++;
    const cell = d.type === "check" ? -1 : cells;
    if (cell >= 0) cells += TWO_CELLS.includes(d.type) ? 2 : 1;
    const below = childrenOf(d);
    const action = d.type === "act" ? brain.actions.get(d.name) : undefined;
    const check = d.type === "check" || d.type === "guard" ? brain.checks.get(d.name) : undefined;
    return {
      index,
      doc: d,
      path,
      children: below.map((c, i) => visit(c, path === "" ? String(i) : `${path}.${i}`)),
      cell,
      action,
      check,
      params: { ...(action ?? check)?.params, ...("with" in d ? d.with : {}) },
      machine: d.type === "machine" ? compileMachine(brain, d) : undefined,
      options:
        d.type !== "utility"
          ? []
          : d.options.map(({ weight = 1, score }) => ({
              weight,
              considerations: score.map(
                ({ name: input, with: given, from, to, curve = "linear" }) => {
                  const found = brain.scores.get(input) as Score;
                  return { score: found, params: { ...found.params, ...given }, from, to, curve };
                },
              ),
            })),
    };
  };
  const top = visit(root, "");
  if (nodes > MAX_NODES || cells > MAX_CELLS) {
    r.fail(
      `${nodes} nodes that need ${cells} cells; at most ${MAX_NODES} and ${MAX_CELLS} are possible`,
    );
  }
  return { brain, root: top };
}
