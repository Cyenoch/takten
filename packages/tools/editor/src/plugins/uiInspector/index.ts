import { Effect, Layer } from "effect";
import { createElement } from "react";

import { definePlugin, EditorServiceKey, PlayServiceKey } from "../../client/api";
import { activePreviewUiStore, uiPreviewModeStore } from "../uiPreview/model";
import { UiInspectorPanel } from "./panel";
import { createTsxUiWritebackAdapter } from "./tsxWriteback";

const ICON = {
  path: "M2.5 3h11v10h-11zM2.5 6.5h11M6.5 6.5V13",
};

/** Live retained UI inspector panel: tree, box model, overrides, pick mode, and timeScale. */
export const uiInspectorPlugin = definePlugin({
  name: "editor-ui-inspector",
  requires: [EditorServiceKey, PlayServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const play = yield* PlayServiceKey;
        const owner = "editor-ui-inspector";
        yield* editor.uiWriteback(createTsxUiWritebackAdapter(), owner);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const stopPlay = play.state.subscribe(() => editor.workspace?.look());
            const stopPreview = activePreviewUiStore.subscribe(() => editor.workspace?.look());
            const stopUiMode = uiPreviewModeStore.subscribe(() => editor.workspace?.look());
            return () => {
              stopPlay();
              stopPreview();
              stopUiMode();
            };
          }),
          (stop) => Effect.sync(stop),
        );
        yield* editor.panel(
          {
            id: "uiInspector",
            title: "UI Inspector",
            icon: ICON,
            area: "right",
            order: 2,
            ownScroll: true,
            when: () =>
              uiPreviewModeStore.state.active ||
              play.state.state.run !== null ||
              activePreviewUiStore.state.target !== null,
            empty: () =>
              !uiPreviewModeStore.state.active &&
              play.state.state.run === null &&
              activePreviewUiStore.state.target === null,
            render: () => createElement(UiInspectorPanel, { play }),
          },
          owner,
        );
      }),
    ),
});
