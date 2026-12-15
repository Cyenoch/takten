import type { DataReader } from "@takten/assets";

import { TURNS, type TurnKind } from "./squad";

export type Params = Readonly<Record<string, number | boolean | string>>;

interface LeafRef {
  readonly name: string;
  /** Only what differs from the defaults of the action or check. */
  readonly with?: Params;
}

/** Turns one number about the situation into 0 to 1. */
export interface ConsiderationDoc extends LeafRef {
  /** The value that counts as 0, and the one that counts as 1. `from` may be the larger one. */
  readonly from: number;
  readonly to: number;
  /** Default `linear`. `square` only cares near `to`, `root` already near `from`, `smooth` is an S. */
  readonly curve?: Curve;
}

export interface OptionDoc {
  /** Multiplied. Default 1. */
  readonly weight?: number;
  /**
   * All multiplied, so one that is 0 rules the option out. Each is raised a little before, the more there are, or
   * options with many considerations would lose: three times 0.9 counts for more than once 0.8.
   */
  readonly score: readonly ConsiderationDoc[];
  readonly child: NodeDoc;
}

export interface CheckDoc extends LeafRef {
  readonly type: "check";
  readonly not?: boolean;
}

/** A behavior that starts over when it has ended, or the end of the machine with that result. */
export type StateDoc =
  | { readonly child: NodeDoc; readonly end?: undefined }
  | { readonly end: "success" | "failure"; readonly child?: undefined };

/** Taken when everything it names holds. */
export interface TransitionDoc<TState extends string = string> {
  /** `*` is every state but `to`. */
  readonly from: TState | "*";
  readonly to: TState;
  readonly when?: CheckDoc;
  /** Only after this many steps in the state. */
  readonly after?: number;
  /** Only when the behavior of the state has just ended like this. */
  readonly on?: "success" | "failure";
}

const CURVES = ["linear", "square", "root", "smooth"] as const;
export type Curve = (typeof CURVES)[number];

/**
 * A behavior tree as written to files. A node succeeds, fails, or is still running and goes on there at the next
 * thought. Times are simulation steps.
 */
export type NodeDoc =
  /** `sequence`: one after the other until one fails. `selector`: until one succeeds. */
  | { readonly type: "sequence" | "selector"; readonly children: readonly NodeDoc[] }
  /** A selector that tries its first children again at every thought. One that no longer fails stops a later one. */
  | { readonly type: "priority"; readonly children: readonly NodeDoc[] }
  /**
   * All at once. `all` succeeds when every child has and fails with the first that fails; `one` the other way round.
   * Children that still run are stopped then.
   */
  | {
      readonly type: "parallel";
      readonly until: "all" | "one";
      readonly children: readonly NodeDoc[];
    }
  | ({ readonly type: "act" } & LeafRef)
  | CheckDoc
  /** Runs its child only while the check holds, and stops it otherwise. */
  | ({ readonly type: "guard"; readonly not?: boolean; readonly child: NodeDoc } & LeafRef)
  | { readonly type: "invert" | "succeed"; readonly child: NodeDoc }
  /** Until the child has succeeded `times` times, or fails. 0 = without end. */
  | { readonly type: "repeat"; readonly times: number; readonly child: NodeDoc }
  /** Fails for `steps` after the child ended or was stopped. A child that fails at once starts no cooldown. */
  | { readonly type: "cooldown"; readonly steps: number; readonly child: NodeDoc }
  /** Stops the child and fails when it runs for longer. */
  | { readonly type: "timeout"; readonly steps: number; readonly child: NodeDoc }
  /**
   * Runs its child while the agent has a turn of its `Squad`, and gives it back afterwards. Fails while it waits for
   * one. A higher `priority` goes first, then who has waited longest. An agent asks for one turn at a time: for that of
   * the first such node with the highest priority.
   */
  | {
      readonly type: "turn";
      readonly kind: TurnKind;
      readonly priority?: number;
      readonly child: NodeDoc;
    }
  /** The tree in another file, as if its root were written here. Only in files, and for the same brain. */
  | { readonly type: "tree"; readonly file: string }
  | { readonly type: "wait"; readonly steps: number }
  /** A state machine whose states are behaviors. */
  | {
      readonly type: "machine";
      readonly start: string;
      readonly states: Readonly<Record<string, StateDoc>>;
      /** The first that applies is taken, at most one per thought. */
      readonly transitions: readonly TransitionDoc[];
    }
  /**
   * Does what scores highest, and scores again at every thought. The current option counts `1 + momentum` times as
   * much, against going back and forth. If an option fails, the next best is tried.
   */
  | {
      readonly type: "utility";
      readonly momentum?: number;
      readonly options: readonly OptionDoc[];
    };

const TYPES = [
  "sequence",
  "selector",
  "priority",
  "parallel",
  "act",
  "check",
  "guard",
  "invert",
  "succeed",
  "repeat",
  "cooldown",
  "timeout",
  "turn",
  "tree",
  "wait",
  "utility",
  "machine",
] as const satisfies readonly NodeDoc["type"][];

/** Default parameters by name. */
export interface LeafNames {
  readonly actions: ReadonlyMap<string, Params>;
  readonly checks: ReadonlyMap<string, Params>;
  readonly scores: ReadonlyMap<string, Params>;
}

const MAX_STEPS = 1e6;

function readLeaf(r: DataReader, known: ReadonlyMap<string, Params>): LeafRef {
  const name = r.at("name").oneOf([...known.keys()]);
  const defaults = known.get(name) as Params;
  if (!r.has("with")) return { name };
  const raw = r.at("with").only(...Object.keys(defaults));
  const given: Record<string, number | boolean | string> = {};
  for (const [key, initial] of Object.entries(defaults)) {
    if (!raw.has(key)) continue;
    const value = raw.at(key);
    given[key] =
      typeof initial === "number"
        ? value.number()
        : typeof initial === "boolean"
          ? value.boolean()
          : value.string();
  }
  return { name, with: given };
}

function readOption(r: DataReader, names: LeafNames): OptionDoc {
  r.only("weight", "score", "child");
  const score = r
    .at("score")
    .list()
    .map((c): ConsiderationDoc => {
      c.only("name", "with", "from", "to", "curve");
      const from = c.at("from").number();
      const to = c.at("to").number();
      if (from === to) c.fail("`from` and `to` must differ");
      const curve = c.optional("curve", (v) => v.oneOf(CURVES), undefined);
      return { ...readLeaf(c, names.scores), from, to, ...(curve ? { curve } : {}) };
    });
  return {
    weight: r.optional("weight", (v) => v.number(0), 1),
    score,
    child: readNode(r.at("child"), names),
  };
}

function readCheck(r: DataReader, names: LeafNames): CheckDoc {
  r.only("type", "name", "with", "not");
  r.at("type").oneOf(["check"]);
  const not = r.optional("not", (v) => v.boolean(), false);
  return { type: "check", ...readLeaf(r, names.checks), ...(not ? { not } : {}) };
}

function readMachine(r: DataReader, names: LeafNames): NodeDoc {
  r.only("type", "start", "states", "transitions");
  const raw = r.at("states");
  if (typeof raw.value !== "object" || raw.value === null) raw.fail("expected an object");
  const states = Object.keys(raw.value as object).sort();
  if (states.length === 0) raw.fail("expected at least one state");
  return {
    type: "machine",
    start: r.at("start").oneOf(states),
    states: Object.fromEntries(
      states.map((name): [string, StateDoc] => {
        const state = raw.at(name).only("child", "end");
        if (state.has("child") === state.has("end")) state.fail("expected either `child` or `end`");
        return state.has("end")
          ? [name, { end: state.at("end").oneOf(["success", "failure"]) }]
          : [name, { child: readNode(state.at("child"), names) }];
      }),
    ),
    transitions: r
      .at("transitions")
      .list()
      .map((t): TransitionDoc => {
        t.only("from", "to", "when", "after", "on");
        if (!t.has("when") && !t.has("after") && !t.has("on")) {
          t.fail("needs `when`, `after` or `on`");
        }
        return {
          from: t.at("from").oneOf(["*", ...states]),
          to: t.at("to").oneOf(states),
          ...(t.has("when") ? { when: readCheck(t.at("when"), names) } : {}),
          ...(t.has("after") ? { after: t.at("after").integer(1, MAX_STEPS) } : {}),
          ...(t.has("on") ? { on: t.at("on").oneOf(["success", "failure"]) } : {}),
        };
      }),
  };
}

/** Throws with the place of the first mistake. */
export function readNode(r: DataReader, names: LeafNames): NodeDoc {
  const type = r.at("type").oneOf(TYPES);
  const child = () => readNode(r.at("child"), names);
  const children = () => {
    const list = r.at("children").list();
    if (list.length === 0) r.at("children").fail("expected at least one child");
    return list.map((c) => readNode(c, names));
  };
  const not = () => (r.optional("not", (v) => v.boolean(), false) ? { not: true } : {});
  switch (type) {
    case "sequence":
    case "selector":
    case "priority":
      r.only("type", "children");
      return { type, children: children() };
    case "parallel": {
      r.only("type", "until", "children");
      const list = children();
      if (list.length > 16) r.at("children").fail("at most 16 children can run at once");
      return { type, until: r.at("until").oneOf(["all", "one"]), children: list };
    }
    case "act":
      r.only("type", "name", "with");
      return { type, ...readLeaf(r, names.actions) };
    case "check":
      return readCheck(r, names);
    case "machine":
      return readMachine(r, names);
    case "guard":
      r.only("type", "name", "with", "not", "child");
      return { type, ...readLeaf(r, names.checks), ...not(), child: child() };
    case "invert":
    case "succeed":
      r.only("type", "child");
      return { type, child: child() };
    case "repeat":
      r.only("type", "times", "child");
      return { type, times: r.at("times").integer(0, MAX_STEPS), child: child() };
    case "cooldown":
    case "timeout":
      r.only("type", "steps", "child");
      return { type, steps: r.at("steps").integer(1, MAX_STEPS), child: child() };
    case "turn": {
      r.only("type", "kind", "priority", "child");
      const priority = r.optional("priority", (v) => v.number(), 0);
      return { type, kind: r.at("kind").oneOf(TURNS), priority, child: child() };
    }
    case "tree":
      r.only("type", "file");
      return { type, file: r.at("file").string() };
    case "wait":
      r.only("type", "steps");
      return { type, steps: r.at("steps").integer(1, MAX_STEPS) };
    case "utility": {
      r.only("type", "momentum", "options");
      const options = r.at("options").list();
      if (options.length === 0) r.at("options").fail("expected at least one option");
      return {
        type,
        momentum: r.optional("momentum", (v) => v.number(0), 0),
        options: options.map((o) => readOption(o, names)),
      };
    }
  }
}
