import type {
  ActionDef,
  ActionDefs,
  ActionNames,
  Actions,
  AxisDef,
  TriggerDef,
  TriggerNames,
  DefaultBindings,
  VectorDef,
} from "./actions";
import { axisIndex, clashes, isChord, stickAxes, toBinding, type Binding } from "./controls";
import { DEFAULT_TUNING, tuningProblem, type Tuning } from "./stick";
import type { TouchLayout } from "./touch";

/** What bindings belong to: `"jump"`, `"steer.positive"`, `"steer.axis"`, `"move.left"`, `"move.stick"`. */
export type SlotNames<D extends ActionDefs> =
  | ActionNames<D, "button">
  | `${ActionNames<D, "axis">}.${"negative" | "positive" | "axis"}`
  | `${ActionNames<D, "vector">}.${"left" | "right" | "up" | "down" | "stick"}`;

interface Slot {
  readonly name: string;
  readonly action: string;
  /** "digital" takes chords, the others a whole axis or stick. */
  readonly kind: "digital" | "axis" | "stick";
  readonly defaults: readonly Binding[];
  readonly fixed: boolean;
  readonly context: string | undefined;
}

export type RebindResult<TSlot extends string = string> =
  | { readonly status: "ok" }
  /** Nothing changed: these slots already use the control. */
  | { readonly status: "conflict"; readonly slots: readonly TSlot[] }
  /** Nothing changed: the slot, or one that uses the control, is `fixed`. */
  | { readonly status: "fixed"; readonly slots: readonly TSlot[] };

export interface RebindOptions {
  /** The binding of the slot to replace. Without it the new one is added. */
  readonly replace?: Binding;
  /**
   * `unbind` takes the control away from the other slots. `swap` also gives them the replaced binding, unless it would
   * clash with yet another slot. Default `reject`.
   */
  readonly onConflict?: "reject" | "swap" | "unbind";
}

/** Only what differs from the definitions, so that new defaults reach players who never changed them. JSON. */
export interface BindingsDoc {
  readonly version: 1;
  readonly slots?: Readonly<Record<string, readonly string[]>>;
  readonly tuning?: Readonly<Record<string, Tuning>>;
  /** By the action of the control. */
  readonly touch?: Readonly<Record<string, Partial<TouchLayout>>>;
}

/** What is wrong with the values, or undefined. */
function touchProblem({ offset, scale, opacity }: TouchLayout): string | undefined {
  if (offset && !(Number.isFinite(offset.x) && Number.isFinite(offset.y))) {
    return "the offset must be two numbers";
  }
  if (!(scale >= 0.5 && scale <= 2)) return `the scale must be in [0.5, 2], got ${scale}`;
  return opacity >= 0 && opacity <= 1 ? undefined : `the opacity must be in [0, 1], got ${opacity}`;
}

function slotsOf(defs: ActionDefs, own: DefaultBindings): Slot[] {
  const slots: Slot[] = [];
  for (const [action, def] of Object.entries(defs)) {
    if (def.kind === "gesture" || def.kind === "delta") continue;
    const { fixed = false, context } = def;
    const add = (part: string, kind: Slot["kind"], defaults: readonly string[]) => {
      const name = part ? `${action}.${part}` : action;
      slots.push({
        name,
        action,
        kind,
        defaults: (own[name] ?? defaults).map(toBinding),
        fixed,
        context,
      });
    };
    if (def.kind === "button") {
      add("", "digital", [
        ...(def.keys ?? []),
        ...(def.gamepadButtons ?? []).map((i) => `pad:${i}`),
        ...(def.pointerButtons ?? []).map((name) => `pointer:${name}`),
      ]);
    } else if (def.kind === "axis") {
      add("negative", "digital", def.negative ?? []);
      add("positive", "digital", def.positive ?? []);
      add("axis", "axis", def.gamepadAxis === undefined ? [] : [`axis:${def.gamepadAxis}`]);
    } else {
      for (const part of ["left", "right", "up", "down"] as const) {
        add(part, "digital", def[part] ?? []);
      }
      add("stick", "stick", def.gamepadStick ? [`stick:${def.gamepadStick}`] : []);
    }
  }
  return slots;
}

const isTunable = (def: ActionDef): def is AxisDef | VectorDef | TriggerDef =>
  def.kind === "axis" || def.kind === "vector" || "analog" in def;

const fits = (slot: Slot, binding: string): boolean =>
  slot.kind === "digital"
    ? isChord(binding)
    : slot.kind === "axis"
      ? axisIndex(binding) !== undefined
      : stickAxes(binding) !== undefined;

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The bindings of one player. Lives outside the Arena: the simulation only ever sees actions. */
export class Bindings<D extends ActionDefs = ActionDefs> {
  private readonly slots: ReadonlyMap<string, Slot>;
  private readonly bound = new Map<string, readonly Binding[]>();
  private readonly tuned = new Map<string, Tuning>();
  /** Put together on demand: sampling asks for it in every step. */
  private readonly tunings = new Map<string, Required<Tuning>>();
  private readonly touched = new Map<string, Partial<TouchLayout>>();

  /** @internal */
  constructor(
    private readonly actions: Actions<D>,
    private readonly changed: () => void,
    player = 0,
  ) {
    const own = actions.defaults[player] ?? {};
    this.slots = new Map(slotsOf(actions.defs, own).map((slot) => [slot.name, slot]));
    for (const name of Object.keys(own)) this.slot(name);
    for (const slot of this.slots.values()) {
      const bad = slot.defaults.find((binding) => !fits(slot, binding));
      if (bad !== undefined) throw new Error(`[input] "${slot.name}" cannot be bound to "${bad}"`);
    }
    for (const action of Object.keys(actions.defs)) {
      const problem = tuningProblem(this.tuning(action));
      if (problem) throw new Error(`[input] action "${action}": ${problem}`);
    }
  }

  /** Every slot, in the order of the definitions. */
  get slotNames(): readonly SlotNames<D>[] {
    return [...this.slots.keys()] as SlotNames<D>[];
  }

  get(slot: SlotNames<D>): readonly Binding[] {
    return this.of(this.slot(slot));
  }

  /** Slots that could not be told apart from `slot` if it had this binding. */
  conflicts(slot: SlotNames<D>, binding: Binding): readonly SlotNames<D>[] {
    const own = this.slot(slot);
    return [...this.slots.values()]
      .filter((other) => other !== own && this.together(own, other))
      .filter((other) => this.of(other).some((used) => clashes(used, binding)))
      .map((other) => other.name as SlotNames<D>);
  }

  /** Changes one binding. A control that is held right now counts again once it was let go. */
  rebind(
    slot: SlotNames<D>,
    binding: Binding,
    options: RebindOptions = {},
  ): RebindResult<SlotNames<D>> {
    const { replace, onConflict = "reject" } = options;
    const own = this.slot(slot);
    if (!fits(own, binding)) throw new Error(`[input] "${slot}" cannot be bound to "${binding}"`);
    const before = this.of(own);
    if (replace !== undefined && !before.includes(replace)) {
      throw new Error(`[input] "${slot}" is not bound to "${replace}"`);
    }
    if (own.fixed) return { status: "fixed", slots: [slot] };
    const taken = this.conflicts(slot, binding);
    const fixed = taken.filter((name) => this.slot(name).fixed);
    if (fixed.length > 0) return { status: "fixed", slots: fixed };
    if (taken.length > 0 && onConflict === "reject") return { status: "conflict", slots: taken };

    const others = before.filter((b) => b !== binding);
    this.bound.set(
      slot,
      replace === undefined || replace === binding
        ? before.includes(binding)
          ? before
          : [...before, binding]
        : before.flatMap((b) => (b === replace ? [binding] : others.includes(b) ? [b] : [])),
    );
    for (const name of taken) {
      const left = this.of(this.slot(name)).filter((used) => !clashes(used, binding));
      this.bound.set(name, left);
      if (onConflict !== "swap" || replace === undefined) continue;
      if (fits(this.slot(name), replace) && this.conflicts(name, replace).length === 0) {
        this.bound.set(name, [...left, replace]);
      }
    }
    this.changed();
    return { status: "ok" };
  }

  unbind(slot: SlotNames<D>, binding: Binding): void {
    const own = this.slot(slot);
    if (own.fixed) throw new Error(`[input] "${slot}" is fixed`);
    this.bound.set(
      slot,
      this.of(own).filter((b) => b !== binding),
    );
    this.changed();
  }

  /** Dead zone, response curve and inversion of the gamepad axes or triggers of an action. */
  tuning(action: string): Required<Tuning> {
    const known = this.tunings.get(action);
    if (known) return known;
    const def = this.actions.defs[action];
    if (!def) throw new Error(`[input] no action named "${action}"`);
    const defined: Tuning = isTunable(def) ? def : {};
    const pick = { ...defined, ...this.tuned.get(action) };
    const tuning = {
      deadzone: pick.deadzone ?? DEFAULT_TUNING.deadzone,
      saturation: pick.saturation ?? DEFAULT_TUNING.saturation,
      exponent: pick.exponent ?? DEFAULT_TUNING.exponent,
      invertX: pick.invertX ?? DEFAULT_TUNING.invertX,
      invertY: pick.invertY ?? DEFAULT_TUNING.invertY,
    };
    this.tunings.set(action, tuning);
    return tuning;
  }

  /** Changes some values of `tuning`. */
  tune(action: ActionNames<D, "axis" | "vector"> | TriggerNames<D>, change: Tuning): void {
    const problem = tuningProblem({ ...this.tuning(action), ...change });
    if (problem) throw new Error(`[input] action "${action}": ${problem}`);
    this.tuned.set(action, { ...this.tuned.get(action), ...change });
    this.tunings.clear();
    this.changed();
  }

  /** The player's layout of the on-screen control of an action. To move one, use `LiveInput.moveControl`. */
  touchLayout(action: string): TouchLayout {
    if (!this.hasControl(action)) {
      throw new Error(`[input] action "${action}" has no on-screen control`);
    }
    return { scale: 1, opacity: 1, ...this.touched.get(action) };
  }

  /** Changes some values of `touchLayout`. */
  setTouchLayout(action: string, change: Partial<TouchLayout>): void {
    const problem = touchProblem({ ...this.touchLayout(action), ...change });
    if (problem) throw new Error(`[input] action "${action}": ${problem}`);
    this.touched.set(action, { ...this.touched.get(action), ...change });
  }

  /** Back to the definitions: everything, or only the on-screen controls, or only the rest. */
  reset(part?: "touch" | "bindings"): void {
    if (part !== "bindings") this.touched.clear();
    if (part === "touch") return;
    this.bound.clear();
    this.tuned.clear();
    this.tunings.clear();
    this.changed();
  }

  /** For the save file or settings. */
  save(): BindingsDoc {
    const slots: Record<string, readonly string[]> = {};
    for (const slot of this.slots.values()) {
      if (!sameList(this.of(slot), slot.defaults)) slots[slot.name] = this.of(slot);
    }
    return {
      version: 1,
      slots,
      tuning: Object.fromEntries(this.tuned),
      touch: Object.fromEntries(this.touched),
    };
  }

  /**
   * Replaces everything by what `save` returned, possibly in an older version of the game. Entries that no longer fit
   * keep their defaults and are returned, each as a sentence for the log.
   */
  load(raw: unknown): readonly string[] {
    if (!isRecord(raw) || raw["version"] !== 1) {
      throw new Error("[input] these are not bindings of version 1");
    }
    const problems: string[] = [];
    this.bound.clear();
    this.tuned.clear();
    this.tunings.clear();
    this.touched.clear();
    const section = (key: string) => {
      const value = raw[key] ?? {};
      if (isRecord(value)) return Object.entries(value);
      problems.push(`"${key}" is not an object`);
      return [];
    };
    for (const [name, list] of section("slots")) {
      const slot = this.slots.get(name);
      if (!slot) problems.push(`there is no slot "${name}"`);
      else if (slot.fixed) problems.push(`"${name}" is fixed`);
      else if (
        !Array.isArray(list) ||
        !list.every((b: unknown) => typeof b === "string" && fits(slot, b))
      ) {
        problems.push(`"${name}" has a binding it cannot use`);
      } else this.bound.set(name, [...new Set(list as Binding[])]);
    }
    for (const [action, value] of section("tuning")) {
      const def = Object.hasOwn(this.actions.defs, action) ? this.actions.defs[action] : undefined;
      if (!def || !isTunable(def)) {
        problems.push(`"${action}" is no axis, vector or trigger`);
        continue;
      }
      const known = isRecord(value)
        ? Object.entries(value).filter(
            ([key, v]) =>
              Object.hasOwn(DEFAULT_TUNING, key) &&
              typeof v === typeof DEFAULT_TUNING[key as keyof Tuning],
          )
        : [];
      const tuning = Object.fromEntries(known) as Tuning;
      const problem = tuningProblem({ ...this.tuning(action), ...tuning });
      if (problem) problems.push(`tuning of "${action}": ${problem}`);
      else {
        this.tuned.set(action, tuning);
        this.tunings.clear();
      }
    }
    for (const [action, value] of section("touch")) {
      if (!this.hasControl(action)) {
        problems.push(`"${action}" has no on-screen control`);
        continue;
      }
      const { offset, scale, opacity } = isRecord(value) ? value : {};
      const layout = {
        ...(isRecord(offset) && { offset: { x: offset["x"], y: offset["y"] } }),
        ...(scale !== undefined && { scale }),
        ...(opacity !== undefined && { opacity }),
      } as Partial<TouchLayout>;
      const problem = touchProblem({ ...this.touchLayout(action), ...layout });
      if (problem) problems.push(`touch layout of "${action}": ${problem}`);
      else this.touched.set(action, layout);
    }
    this.changed();
    return problems;
  }

  private hasControl(action: string): boolean {
    const def = Object.hasOwn(this.actions.defs, action) ? this.actions.defs[action] : undefined;
    return (
      (def?.kind === "button" && def.touch !== undefined) ||
      (def?.kind === "vector" && def.joystick !== undefined)
    );
  }

  private slot(name: string): Slot {
    const slot = this.slots.get(name);
    if (!slot) throw new Error(`[input] there is no slot "${name}" to bind`);
    return slot;
  }

  private of(slot: Slot): readonly Binding[] {
    return this.bound.get(slot.name) ?? slot.defaults;
  }

  private together(a: Slot, b: Slot): boolean {
    return a.context === undefined || b.context === undefined || a.context === b.context;
  }
}
