import { Effect, Layer } from "effect";
import { createElement } from "react";

import { definePlugin, EditorServiceKey, PlayServiceKey, t } from "../../client/api";
import { PerformancePanel } from "./panel";

const ICON = {
  path: "M2.5 12.5h11M4 12.5V8.5M7 12.5V4.5M10 12.5V6.5M13 12.5V3.5",
};

/** Per-frame performance panel: 600-frame bars, totals, and per-system breakdown. */
export const performancePlugin = definePlugin({
  name: "editor-performance",
  requires: [EditorServiceKey, PlayServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const play = yield* PlayServiceKey;
        yield* Effect.acquireRelease(
          Effect.sync(() => play.state.subscribe(() => editor.workspace.look())),
          (stop) => Effect.sync(stop),
        );
        yield* editor.panel(
          {
            id: "performance",
            title: t.performance.title,
            icon: ICON,
            area: "bottom",
            order: 1.5,
            ownScroll: true,
            empty: () => play.state.state.run === null,
            render: () => createElement(PerformancePanel, { play }),
          },
          "editor-performance",
        );
      }),
    ),
});
