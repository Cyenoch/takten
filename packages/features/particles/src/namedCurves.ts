import type { DataReader } from "@takten/assets";
import type { Curve, Gradient } from "@takten/tween";

import type { NamedCurves } from "./effect";

export const CURVE = ".curve.json";
export const GRADIENT = ".gradient.json";
export const FLAT_CURVE: Curve = [{ t: 0, v: 1 }];
export const WHITE_GRADIENT: Gradient = { t: [0], colors: [0xffffffff] };

export function pathIn(r: DataReader, suffix: string): string {
  const path = r.string();
  if (!path.endsWith(suffix)) r.fail(`expected a "${suffix}" file, got "${path}"`);
  return path;
}

/** For the editor and the build: names are checked, the files are not read. */
export const checkedNames: NamedCurves = {
  curve: (r) => (pathIn(r, CURVE), FLAT_CURVE),
  gradient: (r) => (pathIn(r, GRADIENT), WHITE_GRADIENT),
};

/** For effects written in code: they give the curve itself, and nothing loads files for them. */
export const noNames: NamedCurves = {
  curve: (r) => r.fail("curve files can be named only in effect files; in code, give the curve"),
  gradient: (r) =>
    r.fail("gradient files can be named only in effect files; in code, give the colours"),
};
