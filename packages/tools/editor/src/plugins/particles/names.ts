import type { EaseName } from "@takten/tween";

import type { DataValueName } from "../../client/api";
import { t } from "../../client/messages";
import { EXPONENTIAL_DAMPING_EDIT, type Path } from "./model";

const words = t.particles;
const { groups } = words;

/** Parts of an effect that have their own title in the panel. */
const GROUPS: Readonly<Record<string, string>> = {
  bursts: groups.bursts,
  shape: groups.shape,
  turbulence: groups.turbulence,
  attractors: groups.attractors,
  collision: groups.collision,
  planes: groups.planes,
  trail: groups.trail,
  onDeath: groups.onDeath,
};
/** Where the panel uses another word than the one with the name of the key. */
const OTHERS: Readonly<Record<string, string>> = {
  speed: words.particleSpeed,
  textures: words.texture,
  size: words.whirl,
  "trail.color": words.trailColor,
};
const PAIRS: Readonly<Record<string, string>> = { gravity: words.gravity, drift: words.drift };
export const AXES = ["X", "Y"] as const;
/** By key, or by the part it is in where the key alone says too little. */
const UNITS: Readonly<Record<string, string>> = {
  lifetime: "s",
  duration: "s",
  prewarm: "s",
  at: "s",
  every: "s",
  seconds: "s",
  radius: "px",
  inner: "px",
  width: "px",
  height: "px",
  x: "px",
  y: "px",
  "shape.points": "px",
  size: "px",
  speed: "px/s",
  drift: "px/s",
  "turbulence.strength": "px/s",
  gravity: "px/s²",
  acceleration: "px/s²",
  radial: "px/s²",
  tangential: "px/s²",
  "attractors.strength": "px/s²",
};
const ANGLES = new Set(["direction", "spread", "rotation", "spin"]);
/** Values that are a list of their own, not two numbers to pick from. */
const LISTS = new Set(["textures", "color", "startColor", "widthCurve"]);
const STOPS: Readonly<Record<string, string>> = {
  t: words.time,
  v: words.value,
  ease: words.ease,
  alpha: words.stopAlpha,
};
const isIndex = (key: string | undefined) => key !== undefined && /^\d+$/.test(key);

export const dampingUnit = (mode: "linear" | "exponential" | undefined) =>
  mode === "exponential" ? "1/s" : "px/s²";

/** What the number at a path is counted in, unless that is nothing or an angle. */
export function unitOf(path: Path): string | undefined {
  const [key = "", within] = path.filter((part) => !isIndex(part)).toReversed();
  return UNITS[`${within}.${key}`] ?? UNITS[key];
}

/** What the panel calls the value at a path, for the history. */
export function valueName(
  path: Path,
  before?: unknown,
  after?: unknown,
  label?: string,
): DataValueName {
  const titles: string[] = [];
  let within = "";
  let rest = path;
  for (;;) {
    const [key = "", next] = rest;
    const group = GROUPS[key];
    if (group === undefined && !(key === "effect" && next !== undefined)) break;
    within = key;
    rest = rest.slice(1);
    if (group === undefined || (key === "collision" && next === "planes")) continue;
    titles.push(isIndex(next) ? `${group} ${Number(next) + 1}` : group);
    if (isIndex(next)) rest = rest.slice(1);
  }
  const [key, ...inside] = rest;
  if (key === undefined) return { title: titles.join(" ") };
  const { title, ...look } =
    key === "frames" ? framesName(before, after) : leafName(within, key, inside);
  const unit =
    key === "damping" && inside[0] !== "curve"
      ? dampingUnit(label === EXPONENTIAL_DAMPING_EDIT ? "exponential" : "linear")
      : look.unit;
  return { title: [...titles, title].join(" "), ...look, unit };
}

/** A number is frames per second, a text the way they are played. */
function framesName(before: unknown, after: unknown): DataValueName {
  const numbers = [before, after].filter((value) => typeof value === "number").length;
  if (numbers === 2) return { title: words.framesPerSecond };
  return { ...leafName("", "frames", []), titleOnly: numbers === 1 };
}

function leafName(within: string, key: string, inside: Path): DataValueName {
  const [part] = inside;
  const axis = Number(part) % 2 === 1 ? 1 : 0;
  if (within === "shape" && (key === "points" || key === "normals")) {
    const point = words.options.kind.point;
    if (part === undefined) return { title: point };
    const place = `${point} ${Math.floor(Number(part) / 2) + 1}`;
    const direction = key === "normals" ? ` ${words.normal}` : "";
    return {
      title: `${place}${direction} ${AXES[axis]}`,
      unit: key === "points" ? unitOf([within, key]) : undefined,
    };
  }
  if (key === "normal") return { title: words.normal, titleOnly: part !== undefined };
  const pair = PAIRS[key];
  if (pair !== undefined) {
    return { title: part === undefined ? pair : `${pair} ${AXES[axis]}`, unit: unitOf([key]) };
  }
  if (key === "x" || key === "y") {
    return { title: `${words.position} ${key.toUpperCase()}`, unit: unitOf([key]) };
  }

  const word = (words as Readonly<Record<string, unknown>>)[key];
  const title =
    OTHERS[`${within}.${key}`] ?? OTHERS[key] ?? (typeof word === "string" ? word : key);
  const isList = LISTS.has(key);
  if (isList || part === "curve") {
    const stop = STOPS[inside.at(-1) ?? ""];
    const name = isList ? title : `${title} ${words.curve}`;
    return {
      title: stop === undefined ? name : `${name} ${stop}`,
      textOf: stop === words.ease ? (ease) => t.easing(ease as EaseName) : undefined,
    };
  }
  const options = words.options as Readonly<Record<string, Readonly<Record<string, string>>>>;
  return {
    title: part === "1" || part === "max" ? words.highest(title) : title,
    unit: unitOf([within, key]),
    angle: ANGLES.has(key),
    textOf: (value) => options[key]?.[value] ?? value,
  };
}
