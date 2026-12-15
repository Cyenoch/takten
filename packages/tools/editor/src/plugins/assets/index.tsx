import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, takeOutsideFiles, t } from "../../client/api";
import { AssetsPanel, FOLDER_ICON } from "./panel";
import { outsideFiles } from "./service";

export const assetsPlugin = definePlugin({
  name: "editor-assets",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        yield* Effect.acquireRelease(
          Effect.sync(() => takeOutsideFiles(outsideFiles(editor))),
          (stop) => Effect.sync(stop),
        );
        yield* editor.panel(
          {
            id: "assets",
            title: t.assets.title,
            icon: FOLDER_ICON,
            area: "left",
            order: 1,
            ownScroll: true,
            render: AssetsPanel,
          },
          "editor-assets",
        );
      }),
    ),
});
