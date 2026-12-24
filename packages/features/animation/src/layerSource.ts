import type { NumberParameter } from "./condition";
import type { MachineParamsSchema } from "./machineDef";

export type ClipRef3D =
  | string
  | {
      readonly library: string;
      readonly take: string;
      readonly loop: "once" | "loop" | "hold";
      readonly binding?: string;
    };
export interface BoneMaskDoc {
  readonly include: readonly string[];
  readonly descendants?: boolean;
  readonly exclude?: readonly string[];
  readonly weights?: Readonly<Record<string, number>>;
}
export type MachineLayerDoc<W extends string = string> = {
  readonly id: string;
  readonly machine: string;
  readonly mask?: BoneMaskDoc;
  readonly weight: number | W;
  readonly speed: number;
  readonly sync?: string;
  readonly events: "active" | "none";
} & (
  | { readonly mode: "override" }
  | {
      readonly mode: "additive";
      readonly reference: "rest" | { readonly take: string; readonly time: number };
    }
);
export type TypedLayers<P> = readonly MachineLayerDoc<NumberParameter<P>>[];

type Fail = (path: string[], message: string) => never;
function fields(raw: unknown, keys: string[], path: string[], fail: Fail) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(path, "expected an object");
  for (const key of Object.keys(raw))
    if (!keys.includes(key)) fail([...path, key], "unexpected field");
  return raw as Record<string, unknown>;
}
function name(value: unknown, path: string[], fail: Fail) {
  if (typeof value !== "string" || !value.trim()) fail(path, "expected a non-empty name");
  return value;
}
function unitWeight(value: unknown, path: string[], fail: Fail) {
  if (typeof value !== "number" || !(value >= 0 && value <= 1))
    fail(path, "expected a weight in [0, 1]");
  return value;
}
export function readClipRef(raw: unknown, fail: Fail): ClipRef3D {
  if (typeof raw === "string") return name(raw, [], fail);
  const ref = fields(raw, ["library", "take", "loop", "binding"], [], fail);
  const loop = ref.loop;
  if (loop !== "loop" && loop !== "once" && loop !== "hold")
    fail(["loop"], "expected once, loop or hold");
  return {
    library: name(ref.library, ["library"], fail),
    take: name(ref.take, ["take"], fail),
    loop,
    ...(ref.binding !== undefined && { binding: name(ref.binding, ["binding"], fail) }),
  };
}
function readMask(raw: unknown, path: string[], fail: Fail): BoneMaskDoc {
  const mask = fields(raw, ["include", "descendants", "exclude", "weights"], path, fail);
  function ids(key: string) {
    const values = mask[key];
    if (
      !Array.isArray(values) ||
      (!values.length && key === "include") ||
      new Set(values).size !== values.length
    )
      fail([...path, key], "expected distinct target IDs");
    return values.map((id, i) => name(id, [...path, key, String(i)], fail));
  }
  const descendants = mask.descendants;
  if (descendants !== undefined && typeof descendants !== "boolean")
    fail([...path, "descendants"], "expected boolean");
  const weights = mask.weights;
  if (weights !== undefined && (!weights || typeof weights !== "object" || Array.isArray(weights)))
    fail([...path, "weights"], "expected joint weights");
  return {
    include: ids("include"),
    ...(descendants && { descendants }),
    ...(mask.exclude !== undefined && { exclude: ids("exclude") }),
    ...(weights && {
      weights: Object.fromEntries(
        Object.keys(weights)
          .sort()
          .map((id) => [
            id,
            unitWeight((weights as Record<string, unknown>)[id], [...path, "weights", id], fail),
          ]),
      ),
    }),
  };
}
/** Both document and TS builders own a validated copy of the same ordered source. */
export function readLayers(
  raw: unknown,
  parameters: MachineParamsSchema,
  fail: Fail,
): MachineLayerDoc[] {
  if (!Array.isArray(raw)) fail([], "expected an ordered list of layers");
  if (raw.length > 2) fail([], "requires " + raw.length + " additional layers, available 2");
  const ids = new Set(["base"]);
  return raw.map((item, index) => {
    const path = [String(index)];
    const layer = fields(
      item,
      ["id", "machine", "weight", "mask", "speed", "sync", "events", "mode", "reference"],
      path,
      fail,
    );
    const id = name(layer.id, [...path, "id"], fail);
    if (ids.has(id)) fail([...path, "id"], "duplicate or reserved layer " + id);
    const sync = layer.sync;
    if (sync !== undefined && (typeof sync !== "string" || !ids.has(sync)))
      fail([...path, "sync"], id + " must follow base or an earlier layer");
    ids.add(id);
    const { speed, events, weight } = layer;
    if (typeof speed !== "number" || !Number.isFinite(speed))
      fail([...path, "speed"], "expected finite speed");
    if (events !== "active" && events !== "none")
      fail([...path, "events"], "expected active or none");
    if (typeof weight === "string" && typeof parameters[weight] !== "number")
      fail([...path, "weight"], weight + " is not a number parameter");
    const initial = unitWeight(
      typeof weight === "string" ? parameters[weight] : weight,
      [...path, "weight"],
      fail,
    );
    const base = {
      id,
      machine: name(layer.machine, [...path, "machine"], fail),
      speed,
      events: events as "active" | "none",
      weight: typeof weight === "string" ? weight : initial,
      ...(sync && { sync }),
      ...(layer.mask !== undefined && { mask: readMask(layer.mask, [...path, "mask"], fail) }),
    };
    if (layer.mode === "override") {
      if (layer.reference !== undefined)
        fail([...path, "reference"], "only additive layers have a reference");
      return { ...base, mode: "override" };
    }
    if (layer.mode !== "additive") fail([...path, "mode"], "expected override or additive");
    if (layer.reference === "rest") return { ...base, mode: "additive", reference: "rest" };
    const ref = fields(layer.reference, ["take", "time"], [...path, "reference"], fail);
    if (typeof ref.time !== "number" || !Number.isFinite(ref.time) || ref.time < 0)
      fail([...path, "reference", "time"], "expected nonnegative seconds");
    return {
      ...base,
      mode: "additive",
      reference: { take: name(ref.take, [...path, "reference", "take"], fail), time: ref.time },
    };
  });
}

export const takeKey = (ref: Exclude<ClipRef3D, string>) =>
  JSON.stringify([ref.library, ref.binding, ref.take]);
