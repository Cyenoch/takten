import {
  DocumentError,
  jsonPointer,
  isObject,
  stringifyCanonical,
  type JsonObject,
  type JsonValue,
} from "@takten/scene";
import { easeNames, type EaseName } from "@takten/tween";

import {
  readLayers,
  readClipRef,
  type MachineLayerDoc,
  type ClipRef3D,
  type TypedLayers,
} from "./layerSource";
import { parseJson } from "./clipDoc";
import {
  parseCondition,
  type Condition,
  type NumberParameter,
  type ParameterDocs,
} from "./condition";
import { MAX_PARAMETERS } from "./components";
import { isInside } from "./machine";
import { DocReader, type Section } from "./reader";

/** Mixes motions by the position of one or two parameters between its points. */
export interface BlendSpaceDoc {
  /** Number parameter. */
  readonly x: string;
  /** With it the space is two-dimensional. */
  readonly y?: string;
  /** Plays only the closest point instead of mixing. */
  readonly nearest?: boolean;
  /** With `nearest`: seconds in which the pose changes over to another point. */
  readonly fade?: number;
  readonly points: {
    readonly [id: string]: MotionDoc & { readonly x: number; readonly y?: number };
  };
}

/** Plays `base` and adds what `delta` changes relative to its own first frame. */
export interface AddDoc {
  readonly base: MotionDoc;
  readonly delta: MotionDoc;
  /** Number parameter; 0 is `base` alone. Without it `delta` is added in full. */
  readonly weight?: string;
}

export interface ClipMotionDoc {
  readonly clip: ClipRef3D;
  /**
   * Number parameter that says how many seconds into the clip to show, instead of playing it: an aim, a lever, a
   * wound that closes. Such a clip sends no events.
   */
  readonly at?: string;
  readonly blend?: undefined;
  readonly add?: undefined;
}

/** What a state plays. Blend spaces and additions nest, like the nodes of a blend tree. */
export type MotionDoc =
  | ClipMotionDoc
  | { readonly blend: BlendSpaceDoc; readonly clip?: undefined; readonly add?: undefined }
  | { readonly add: AddDoc; readonly clip?: undefined; readonly blend?: undefined };

/** Every clip leaf in a state, including additive deltas and nested blend spaces. */
export function motionClipRefs(motion: MotionDoc): ClipRef3D[] {
  if (motion.blend) return Object.values(motion.blend.points).flatMap(motionClipRefs);
  if (motion.add) return [...motionClipRefs(motion.add.base), ...motionClipRefs(motion.add.delta)];
  return [motion.clip];
}

export function machineClipRefs(doc: MachineDoc): ClipRef3D[] {
  return Object.values(doc.states).flatMap((state) =>
    state.machine === undefined ? motionClipRefs(state) : [],
  );
}

export type StateDoc =
  | (MotionDoc & {
      /** Factor, or the number parameter that holds it. Negative plays backwards. */
      readonly speed?: number | string;
      readonly machine?: undefined;
    })
  /** Stands for all states of another state machine, as a group with the name of this state. */
  | { readonly machine: string };

export interface TransitionDoc {
  /**
   * A state, a group (from any state in it) or `*` (from any state). From a group or `*` to where the machine already
   * is, it does not start the state over: while it applies, it keeps lower priorities from leading away.
   */
  readonly from: string;
  /** A state, or a group, which starts at its start state. */
  readonly to: string;
  /** E.g. `"grounded && speed > 0.1"`. Without it the transition only waits for `atEnd` and `after`. */
  readonly when?: string;
  /** Only once the state's motion has ended, or has just completed a round if it loops. */
  readonly atEnd?: boolean;
  /** Only after this many seconds in the state. */
  readonly after?: number;
  /** Seconds of crossfade. A transition can be taken in the middle of another one's crossfade. */
  readonly duration?: number;
  /** Crossfade curve. */
  readonly ease?: EaseName;
  /** The highest one wins when several are possible, then the first id in alphabetical order. */
  readonly priority?: number;
  /** The new state starts as far into its motion as the old one was, e.g. to keep feet in step. */
  readonly sync?: boolean;
}

/**
 * States, and transitions between them. States named `air/jump` and `air/fall` form the group `air`: a machine
 * within the machine, to any depth.
 */
export interface MachineDoc<P extends ParameterDocs = ParameterDocs> {
  readonly parameters?: P;
  readonly layers?: readonly MachineLayerDoc[];
  readonly start: string;
  /** Start state of every group that a transition enters as a whole. */
  readonly groups?: { readonly [group: string]: string };
  readonly states: { readonly [name: string]: StateDoc };
  readonly transitions?: { readonly [id: string]: TransitionDoc };
  /** Where an editor shows states, groups and `*`. Not part of the compiled machine. */
  readonly editor?: { readonly [place: string]: { readonly x: number; readonly y: number } };
}

// ---- Typed builder ----

type GroupsOf<TState extends string> = TState extends `${infer Head}/${infer Rest}`
  ? Head | `${Head}/${GroupsOf<Rest>}`
  : never;

type Place<TState extends string> = TState | GroupsOf<TState>;

/** Names inside of other machines, which only loading can check. */
type InsideOf<S> = {
  [K in keyof S & string]: S[K] extends { readonly machine: string } ? `${K}/${string}` : never;
}[keyof S & string];

type TypedState<P> =
  | (Extract<StateDoc, { readonly machine?: undefined }> & {
      readonly speed?: number | NumberParameter<P>;
      readonly at?: NumberParameter<P>;
    })
  | { readonly machine: string };

/** Writes a state machine in TypeScript: state, group and parameter names and conditions are checked. */
export function stateMachine<
  const S extends { readonly [name: string]: StateDoc },
  const P extends ParameterDocs = {},
  const T extends { readonly [id: string]: TransitionDoc } = {},
>(doc: {
  readonly parameters?: P;
  readonly layers?: TypedLayers<P>;
  readonly start: keyof S & string;
  readonly groups?: { readonly [G in GroupsOf<keyof S & string>]?: keyof S & `${G}/${string}` };
  readonly states: S & { readonly [K in keyof S]: TypedState<P> };
  readonly transitions?: T & {
    readonly [K in keyof T]: Omit<TransitionDoc, "from" | "to" | "when"> & {
      readonly from: Place<keyof S & string> | InsideOf<S> | "*";
      readonly to: Place<keyof S & string> | InsideOf<S>;
      readonly when?: T[K] extends { readonly when: infer W } ? Condition<W, P> : string;
    };
  };
}): MachineDoc<P> {
  return doc as MachineDoc<P>;
}

// ---- Reading and writing files ----

class MachineReader {
  readonly reader: DocReader;
  readonly parameters: ParameterDocs;
  private readonly names: readonly string[];
  private readonly doc: Section;

  constructor(raw: unknown, file: string) {
    this.reader = new DocReader(file);
    this.doc = this.reader.section([], raw, [
      "parameters",
      "layers",
      "start",
      "groups",
      "states",
      "transitions",
      "editor",
    ]);
    const parameters: Record<string, number | boolean | "trigger"> = {};
    this.doc.map("parameters", (path, name, value) => {
      if (!/^[A-Za-z_]\w*$/.test(name)) this.reader.fail(path, `"${name}" is not a valid name`);
      if (
        (typeof value !== "number" || !Number.isFinite(value)) &&
        typeof value !== "boolean" &&
        value !== "trigger"
      ) {
        this.reader.fail(path, `expected a number, true, false or "trigger"`);
        return undefined;
      }
      parameters[name] = value;
      return value;
    });
    this.parameters = parameters;
    this.names = Object.keys(parameters);
    if (this.names.length > MAX_PARAMETERS) {
      this.reader.fail(["parameters"], `at most ${MAX_PARAMETERS} parameters`);
    }
  }

  read(): JsonObject {
    const { doc, reader } = this;
    const states: string[] = [];
    const subMachines: string[] = [];
    doc.map("states", (path, name, raw) => {
      if (!/^[\w-]+(\/[\w-]+)*$/.test(name)) reader.fail(path, `"${name}" is not a valid name`);
      states.push(name);
      if (isObject(raw) && Object.hasOwn(raw, "machine")) {
        subMachines.push(name);
        const sub = reader.section(path, raw, ["machine"]);
        sub.text("machine");
        return sub.out;
      }
      const state = this.motion(path, raw, ["speed"]);
      if (typeof state.source["speed"] === "string") this.number(state, "speed");
      else state.number("speed", 1);
      return state.out;
    });
    if (states.length === 0) reader.fail(["states"], "expected at least one state");
    for (const state of states) {
      if (states.some((other) => other !== state && isInside(other, state))) {
        reader.fail(["states", state], "a group cannot also be a state");
      }
    }
    if (!states.includes(doc.text("start"))) doc.fail("start", "expected the name of a state");
    const groups: string[] = [];
    doc.map("groups", (path, group, start) => {
      groups.push(group);
      if (typeof start === "string" && states.includes(start) && isInside(start, group))
        return start;
      reader.fail(path, `expected the name of a state in "${group}"`);
      return undefined;
    });
    doc.map("transitions", (path, _id, raw) => {
      const t = reader.section(path, raw, [
        "from",
        "to",
        "when",
        "atEnd",
        "after",
        "duration",
        "ease",
        "priority",
        "sync",
      ]);
      /** What is inside of another machine is checked once that one is there. */
      const isLater = (place: string) => subMachines.some((s) => isInside(place, s));
      const from = t.text("from");
      if (!isLater(from) && !states.some((s) => isInside(s, from))) {
        t.fail("from", `no state or group "${from}"`);
      }
      const to = t.text("to");
      if (!isLater(to) && !states.includes(to) && !groups.includes(to)) {
        const isGroup = states.some((s) => isInside(s, to));
        t.fail("to", isGroup ? `add the start state of "${to}" to groups` : `no state "${to}"`);
      }
      if (t.has("when")) this.condition(t);
      const atEnd = t.flag("atEnd");
      const after = t.number("after", 0, 0);
      t.number("duration", 0, 0);
      t.choice("ease", easeNames, "linear");
      t.number("priority", 0);
      t.flag("sync");
      if (!t.has("when") && !atEnd && !t.has("after")) {
        reader.fail(path, `needs "when", "atEnd" or "after"`);
      } else if (!t.has("when") && !atEnd && after === 0) {
        // Keep explicit `after: 0` when it is the sole trigger so canonical round-tripping preserves validity.
        t.out["after"] = 0;
      }
      return t.out;
    });
    doc.map("editor", (path, place, raw) => {
      if (place !== "*" && !states.some((s) => isInside(s, place))) {
        reader.fail(path, `no state or group "${place}"`);
      }
      const at = reader.section(path, raw, ["x", "y"]);
      at.number("x");
      at.number("y");
      return at.out;
    });
    const layers = doc.has("layers")
      ? readLayers(doc.source["layers"], this.parameters, (path, message) =>
          this.invalid(["layers", ...path], message),
        )
      : [];
    reader.finish();
    return { ...doc.out, ...(layers.length && { layers: layers as unknown as JsonValue }) };
  }

  private invalid(path: readonly string[], message: string): never {
    throw new DocumentError({
      issues: [{ file: this.reader.file, path: jsonPointer(path), message }],
    });
  }
  private condition(transition: Section): void {
    const text = transition.text("when");
    try {
      parseCondition(text, this.names, this.parameters);
    } catch (error) {
      transition.fail("when", (error as Error).message);
    }
  }

  private number(section: Section, key: string): void {
    const name = section.text(key);
    if (typeof this.parameters[name] !== "number") {
      section.fail(key, `"${name}" is not a number parameter`);
    }
  }

  private motion(path: readonly string[], raw: unknown, extra: readonly string[]): Section {
    const { reader } = this;
    const motion = reader.section(path, raw, ["clip", "at", "blend", "add", ...extra]);
    const kinds = ["clip", "blend", "add"].filter((kind) => motion.has(kind));
    if (kinds.length !== 1) reader.fail(path, `expected either "clip", "blend" or "add"`);
    if (motion.has("clip"))
      motion.out["clip"] = readClipRef(motion.source["clip"], (key, message) =>
        this.invalid([...path, "clip", ...key], message),
      );
    if (motion.has("at")) {
      if (motion.has("clip")) this.number(motion, "at");
      else motion.fail("at", `needs a "clip"`);
    }
    if (motion.has("blend")) motion.out["blend"] = this.blend(motion);
    if (motion.has("add")) {
      const at = [...path, "add"];
      const add = reader.section(at, motion.source["add"], ["base", "delta", "weight"]);
      for (const key of ["base", "delta"]) {
        add.out[key] = this.motion([...at, key], add.source[key], []).out;
      }
      if (add.has("weight")) this.number(add, "weight");
      motion.out["add"] = add.out;
    }
    return motion;
  }

  private blend(motion: Section): JsonValue {
    const { reader } = this;
    const space = reader.section([...motion.path, "blend"], motion.source["blend"], [
      "x",
      "y",
      "nearest",
      "fade",
      "points",
    ]);
    this.number(space, "x");
    const flat = !space.has("y");
    if (!flat) this.number(space, "y");
    const nearest = space.flag("nearest");
    if (space.number("fade", 0, 0) > 0 && !nearest) space.fail("fade", `needs "nearest"`);
    const taken = new Map<string, string>();
    space.map("points", (path, id, raw) => {
      const point = this.motion(path, raw, flat ? ["x"] : ["x", "y"]);
      const place = `${point.number("x")}, ${flat ? 0 : point.number("y")}`;
      const other = taken.get(place);
      if (other !== undefined) reader.fail(path, `is at the same place as "${other}"`);
      taken.set(place, id);
      return point.out;
    });
    if (taken.size === 0) space.fail("points", "expected at least one point");
    return space.out;
  }
}

/** Checks a state machine and brings it into canonical form: defaults left out. Throws `DocumentError`. */
export function normalizeMachine(raw: unknown, file: string): MachineDoc {
  return new MachineReader(raw, file).read() as unknown as MachineDoc;
}

export const parseMachine = (text: string, file: string): MachineDoc =>
  normalizeMachine(parseJson(text, file), file);

/** The text of the file; a canonical file that is read and written again does not change. */
export const serializeMachine = (doc: MachineDoc, file: string): string =>
  stringifyCanonical(normalizeMachine(doc, file) as unknown as JsonObject);
