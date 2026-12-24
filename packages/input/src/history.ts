import type { World } from "@takten/ecs";
import type { ActionDefs, ComboDef, Direction } from "./actions";
import { getBit, OFFSET, VALUE_SCALE, type InputLayout } from "./layout";

/**
 * When things were last pressed, for buffered presses and combos. Computed from the input bytes inside the step and
 * kept in the Arena: a replay needs only the bytes, and a restored snapshot brings back what was already consumed.
 *
 * Per player, in u32 words; times are step + 1, and 0 is never:
 * the last press of every bit, the last completion of every combo, the last completion of every beginning of every
 * combo (its first press, its first two, ...), and the direction of every vector (0 = none).
 */
export interface HistoryLayout {
  readonly signature: string;
  readonly byteLength: number;
  /** Words of one player. */
  readonly stride: number;
  /** Combo name to the word of its last completion. */
  readonly combos: ReadonlyMap<string, number>;
  /** @internal */
  readonly plans: readonly ComboPlan[];
  /** @internal */
  readonly vectors: readonly { readonly value: number; readonly word: number }[];
}

interface ComboPlan {
  readonly done: number;
  /** Word of the first beginning. */
  readonly prefix: number;
  readonly within: number;
  /** A bit, or a direction (1 to 8) of the vector at index `vector`. */
  readonly steps: readonly {
    readonly bit: number;
    readonly vector: number;
    readonly direction: number;
  }[];
}

/** Clockwise from the right, since y points down. */
const DIRECTIONS: readonly Direction[] = [
  "right",
  "downRight",
  "down",
  "downLeft",
  "left",
  "upLeft",
  "up",
  "upRight",
];
/** A vector shorter than this has no direction. */
const MIN_PUSH = 0.5;
/** tan(22.5 degrees): where a diagonal starts. */
const DIAGONAL = 0.41421356237309503;

export function planHistory(
  defs: ActionDefs,
  layout: InputLayout,
  combos: Readonly<Record<string, ComboDef>>,
): HistoryLayout {
  const names = Object.keys(combos).sort();
  const vectorNames = [...layout.values.keys()].filter((name) => defs[name]?.kind === "vector");
  const done = new Map(names.map((name, i) => [name, layout.bitCount + i]));
  let word = layout.bitCount + names.length;
  const plans = names.map((name): ComboPlan => {
    const { steps, within } = combos[name] as ComboDef;
    const fail = (message: string): never => {
      throw new Error(`[input] combo "${name}": ${message}`);
    };
    if (layout.bits.has(name)) fail("an action has the same name");
    if (steps.length < 2) fail("needs at least two steps");
    if (!Number.isInteger(within) || within < 1) fail(`"within" must be >= 1 step, got ${within}`);
    const prefix = word;
    word += steps.length;
    return {
      done: done.get(name) as number,
      prefix,
      within,
      steps: steps.map((step) => {
        const bit = layout.bits.get(step);
        if (bit !== undefined) return { bit, vector: -1, direction: 0 };
        const [action = "", direction] = step.split(".");
        const vector = vectorNames.indexOf(action);
        const index = DIRECTIONS.indexOf(direction as Direction);
        if (vector < 0 || index < 0) {
          fail(`"${step}" is neither a button, a gesture nor a direction like "move.down"`);
        }
        return { bit: -1, vector, direction: index + 1 };
      }),
    };
  });
  const vectors = vectorNames.map((name) => ({
    value: layout.values.get(name) as number,
    word: word++,
  }));
  return {
    signature: `${layout.signature}${JSON.stringify(names.map((name) => [name, combos[name]]))}`,
    byteLength: word * 4 * layout.players,
    stride: word,
    combos: done,
    plans,
    vectors,
  };
}

function directionOf(x: number, y: number): number {
  if (x * x + y * y < MIN_PUSH * MIN_PUSH) return 0;
  const ax = Math.abs(x);
  const ay = Math.abs(y);
  if (ay < ax * DIAGONAL) return x > 0 ? 1 : 5;
  if (ax < ay * DIAGONAL) return y > 0 ? 3 : 7;
  if (y > 0) return x > 0 ? 2 : 4;
  return x > 0 ? 8 : 6;
}

/** Takes in the input of one step. `words` is the history of all players. */
export function updateHistory(
  world: World,
  layout: InputLayout,
  history: HistoryLayout,
  bytes: Uint8Array,
  view: DataView,
  words: Uint32Array,
  step: number,
): void {
  const now = step + 1;
  const turned = history.vectors.map(() => 0);
  for (let player = 0; player < layout.players; player++) {
    const block = player * layout.stride;
    const base = player * history.stride;
    const down = block + OFFSET.bits + layout.bitBytes;
    for (let bit = 0; bit < layout.bitCount; bit++) {
      if (getBit(bytes, down, bit)) {
        world.markMutated();
        words[base + bit] = now;
      }
    }
    history.vectors.forEach(({ value, word }, i) => {
      const x = view.getInt16(block + value, true) / VALUE_SCALE;
      const y = view.getInt16(block + value + 2, true) / VALUE_SCALE;
      const direction = directionOf(x, y);
      turned[i] = direction === words[base + word] ? 0 : direction;
      if (direction !== words[base + word]) {
        world.markMutated();
        words[base + word] = direction;
      }
    });
    for (const { steps, prefix, within, done } of history.plans) {
      const pressed = (k: number) => {
        const s = steps[k] as ComboPlan["steps"][number];
        return s.bit >= 0 ? getBit(bytes, down, s.bit) : turned[s.vector] === s.direction;
      };
      const at = (k: number) => words[base + prefix + k] as number;
      // From the end, so that one press does not count for two steps of the combo.
      for (let k = steps.length - 1; k >= 0; k--) {
        if (!pressed(k)) continue;
        if (k === 0 || (at(k - 1) > 0 && now - at(k - 1) <= within)) {
          world.markMutated();
          words[base + prefix + k] = now;
        }
      }
      // Presses within one step have no order, so they count in the order of the combo, each once.
      for (let k = 1; k < steps.length; k++) {
        if (at(k) === now || at(k - 1) !== now || !pressed(k)) continue;
        const same = (j: number) =>
          steps[j]?.bit === steps[k]?.bit &&
          steps[j]?.vector === steps[k]?.vector &&
          steps[j]?.direction === steps[k]?.direction;
        let used = false;
        for (let j = k - 1; j >= 0 && at(j) === now; j--) used ||= same(j);
        if (!used) {
          world.markMutated();
          words[base + prefix + k] = now;
        }
      }
      if (at(steps.length - 1) !== now) continue;
      world.markMutated();
      words[base + done] = now;
      // The next one starts over: its presses are not shared with this one.
      words.fill(0, base + prefix, base + prefix + steps.length);
    }
  }
}
