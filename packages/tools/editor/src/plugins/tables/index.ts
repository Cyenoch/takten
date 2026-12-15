import { Effect, Layer } from "effect";

import { definePlugin, EditorServiceKey, t } from "../../client/api";
import { TableView } from "./view";

export { TableView } from "./view";
export * from "./tableState";

/** Visual CSV numeric table editor plugin (matches only managed tables declared in `ContentMeta`). */
export const tablesPlugin = definePlugin({
  name: "editor-tables",
  requires: [EditorServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        yield* editor.fileKind(
          {
            files: ".csv",
            matches: (file, ed) => ed.contentMeta.state.tables.some((table) => table.file === file),
            title: t.assets.kinds.tables,
            icon: "grid",
            view: TableView,
          },
          "editor-tables",
        );
      }),
    ),
});
