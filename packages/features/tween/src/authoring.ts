import { readerKind } from "@takten/commands";
import { defineBuiltinAuthoring } from "@takten/scene";

import { readCurve, readGradient } from "./curve";

/** Files other packages share: particle effects, `Line2D` and others name them by path. */
export const curveKind = readerKind({ suffix: ".curve.json", read: readCurve });
export const gradientKind = readerKind({ suffix: ".gradient.json", read: readGradient });

export const authoring = defineBuiltinAuthoring({
  components: [],
  // Running state that only `tween()` and `sequence()` can set up.
  internal: ["Tween", "TweenGroup"],
});
